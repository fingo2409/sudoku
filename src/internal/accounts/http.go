package accounts

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/argon2"
)

const (
	sessionCookie          = "sudoku_session"
	csrfCookie             = "sudoku_csrf"
	sessionTTL             = 365 * 24 * time.Hour
	sessionRefreshInterval = 7 * 24 * time.Hour
	leaseTTL               = 2 * time.Minute
)

type API struct {
	store        *Store
	mu           sync.Mutex
	loginLimits  map[string]limitWindow
	importGate   chan struct{}
	passwordGate chan struct{}
}

type limitWindow struct {
	start time.Time
	count int
}

type userContextKey struct{}

func contextWithUser(r *http.Request, user User) context.Context {
	return context.WithValue(r.Context(), userContextKey{}, user)
}

func userFromContext(r *http.Request) User {
	user, _ := r.Context().Value(userContextKey{}).(User)
	return user
}

func NewAPI(store *Store) *API {
	return &API{
		store:        store,
		loginLimits:  make(map[string]limitWindow),
		importGate:   make(chan struct{}, 1),
		passwordGate: make(chan struct{}, 1),
	}
}

func (a *API) Register(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/auth/csrf", a.csrf)
	mux.HandleFunc("GET /api/auth/me", a.me)
	mux.HandleFunc("POST /api/auth/register", a.register)
	mux.HandleFunc("POST /api/auth/login", a.login)
	mux.HandleFunc("POST /api/auth/logout", a.logout)
	mux.HandleFunc("DELETE /api/auth/account", a.deleteAccount)
	mux.HandleFunc("GET /api/sync", a.withUser(a.snapshot))
	mux.HandleFunc("POST /api/sync/import", a.withUser(a.importData))
	mux.HandleFunc("POST /api/sync/lease", a.withUser(a.lease))
	mux.HandleFunc("PUT /api/sync/games/{gameID}", a.withUser(a.putGame))
}

func (a *API) csrf(w http.ResponseWriter, r *http.Request) {
	token, err := randomToken(32)
	if err != nil {
		log.Printf("account CSRF token generation failed: %v", err)
		writeAPIError(w, http.StatusInternalServerError, "token_generation_failed", "request failed")
		return
	}
	setCSRFCookie(w, token, time.Now().Add(sessionTTL))
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]string{"csrfToken": token})
}

func (a *API) me(w http.ResponseWriter, r *http.Request) {
	user, ok, err := a.authenticate(w, r)
	if err != nil {
		writeAPIError(w, http.StatusInternalServerError, "auth_storage_failed", "authentication unavailable")
		return
	}
	if !ok {
		writeJSON(w, http.StatusOK, map[string]any{"authenticated": false})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"authenticated": true, "username": user.Username, "accountKey": user.AccountKey})
}

func (a *API) register(w http.ResponseWriter, r *http.Request) {
	if !a.allowAttempt(clientIP(r)) {
		writeAPIError(w, http.StatusTooManyRequests, "rate_limited", "try later")
		return
	}
	if !a.csrfValid(w, r) {
		return
	}
	var body struct {
		Username             string `json:"username"`
		Password             string `json:"password"`
		PasswordConfirmation string `json:"passwordConfirmation"`
	}
	if decodeJSON(w, r, &body) != nil || body.Password != body.PasswordConfirmation || len(body.Password) < 10 || len(body.Password) > 128 {
		writeAPIError(w, http.StatusBadRequest, "invalid_registration", "registration details are invalid")
		return
	}
	if _, _, err := CanonicalUsername(body.Username); err != nil {
		writeAPIError(w, http.StatusBadRequest, "invalid_registration", "registration details are invalid")
		return
	}
	if !a.acquirePasswordSlot(w) {
		return
	}
	hash, err := func() (string, error) {
		defer func() { <-a.passwordGate }()
		return hashPassword(body.Password)
	}()
	if err != nil {
		log.Printf("account password hashing failed: %v", err)
		writeAPIError(w, http.StatusInternalServerError, "account_storage_failed", "account could not be created")
		return
	}
	user, err := a.store.CreateUser(r.Context(), body.Username, hash)
	if errors.Is(err, ErrUsernameExists) {
		writeAPIError(w, http.StatusConflict, "username_unavailable", "account could not be created")
		return
	}
	if err != nil {
		log.Printf("account registration storage failed: %v", err)
		writeAPIError(w, http.StatusInternalServerError, "account_storage_failed", "account could not be created")
		return
	}
	if err := a.createSession(w, r, user); err != nil {
		log.Printf("account registration session creation failed: %v", err)
		if deleteErr := a.store.DeleteUser(r.Context(), user.ID); deleteErr != nil {
			log.Printf("rollback of incomplete account registration failed: %v", deleteErr)
		}
		writeAPIError(w, http.StatusInternalServerError, "session_storage_failed", "account could not be created")
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"authenticated": true, "username": user.Username, "accountKey": user.AccountKey})
}

func (a *API) login(w http.ResponseWriter, r *http.Request) {
	if !a.allowAttempt(clientIP(r)) {
		writeAPIError(w, http.StatusTooManyRequests, "rate_limited", "try later")
		return
	}
	if !a.csrfValid(w, r) {
		return
	}
	var body struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if decodeJSON(w, r, &body) != nil || len(body.Password) > 128 {
		writeAPIError(w, http.StatusUnauthorized, "invalid_credentials", "invalid credentials")
		return
	}
	user, encoded, err := a.store.UserByName(r.Context(), body.Username)
	if errors.Is(err, ErrNotFound) {
		writeAPIError(w, http.StatusUnauthorized, "invalid_credentials", "invalid credentials")
		return
	}
	if err != nil {
		log.Printf("account credential lookup failed: %v", err)
		writeAPIError(w, http.StatusInternalServerError, "account_storage_failed", "account service unavailable")
		return
	}
	if !a.acquirePasswordSlot(w) {
		return
	}
	valid := func() bool {
		defer func() { <-a.passwordGate }()
		return verifyPassword(encoded, body.Password)
	}()
	if !valid {
		writeAPIError(w, http.StatusUnauthorized, "invalid_credentials", "invalid credentials")
		return
	}
	if err := a.createSession(w, r, user); err != nil {
		log.Printf("account login session creation failed: %v", err)
		writeAPIError(w, http.StatusInternalServerError, "session_storage_failed", "account service unavailable")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"authenticated": true, "username": user.Username, "accountKey": user.AccountKey})
}

func (a *API) logout(w http.ResponseWriter, r *http.Request) {
	if !a.csrfValid(w, r) {
		return
	}
	if cookie, err := r.Cookie(sessionCookie); err == nil {
		if err := a.store.RevokeSession(r.Context(), hashToken(cookie.Value)); err != nil {
			log.Printf("account logout session revocation failed: %v", err)
			writeAPIError(w, http.StatusInternalServerError, "session_storage_failed", "logout could not be completed")
			return
		}
	}
	http.SetCookie(w, &http.Cookie{Name: sessionCookie, Value: "", Path: "/", Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode, MaxAge: -1})
	writeJSON(w, http.StatusOK, map[string]bool{"authenticated": false})
}

func (a *API) deleteAccount(w http.ResponseWriter, r *http.Request) {
	if !a.csrfValid(w, r) {
		return
	}
	user, ok, err := a.authenticate(w, r)
	if err != nil {
		writeAPIError(w, http.StatusInternalServerError, "auth_storage_failed", "authentication unavailable")
		return
	}
	if !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
		return
	}
	if err := a.store.DeleteUser(r.Context(), user.ID); err != nil {
		log.Printf("account deletion failed: %v", err)
		writeAPIError(w, http.StatusInternalServerError, "account_storage_failed", "account could not be deleted")
		return
	}
	http.SetCookie(w, &http.Cookie{Name: sessionCookie, Value: "", Path: "/", Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode, MaxAge: -1})
	writeJSON(w, http.StatusOK, map[string]bool{"deleted": true})
}

func (a *API) withUser(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		user, ok, err := a.authenticate(w, r)
		if err != nil {
			writeAPIError(w, http.StatusInternalServerError, "auth_storage_failed", "authentication unavailable")
			return
		}
		if !ok {
			writeAPIError(w, http.StatusUnauthorized, "authentication_required", "authentication required")
			return
		}
		r = r.WithContext(contextWithUser(r, user))
		next(w, r)
	}
}

func (a *API) snapshot(w http.ResponseWriter, r *http.Request) {
	data, err := a.store.Snapshot(r.Context(), userFromContext(r).ID)
	if err != nil {
		log.Printf("account sync snapshot failed: %v", err)
		writeAPIError(w, http.StatusInternalServerError, "sync_unavailable", "sync unavailable")
		return
	}
	writeJSON(w, http.StatusOK, data)
}

func (a *API) importData(w http.ResponseWriter, r *http.Request) {
	if !a.csrfValid(w, r) {
		return
	}
	select {
	case a.importGate <- struct{}{}:
		defer func() { <-a.importGate }()
	default:
		w.Header().Set("Retry-After", "2")
		writeAPIError(w, http.StatusTooManyRequests, "import_in_progress", "another import is in progress")
		return
	}
	var body struct {
		ImportID string          `json:"importId"`
		Stats    json.RawMessage `json:"stats"`
		Games    []Game          `json:"games"`
	}
	if err := decodeJSONLimit(w, r, &body, 4<<20); err != nil {
		log.Printf("account sync import JSON rejected: %v", err)
		status := http.StatusBadRequest
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			status = http.StatusRequestEntityTooLarge
		}
		code, message := "invalid_import_payload", "invalid import payload"
		if status == http.StatusRequestEntityTooLarge {
			code, message = "payload_too_large", "import payload is too large"
		}
		writeAPIError(w, status, code, message)
		return
	}
	if len(body.Games) > 100 {
		log.Printf("account sync import rejected: game limit exceeded")
		writeAPIError(w, http.StatusBadRequest, "invalid_import_payload", "too many games in import batch")
		return
	}
	inserted, err := a.store.PutImport(r.Context(), userFromContext(r).ID, body.ImportID, body.Stats, body.Games)
	if err != nil {
		log.Printf("account sync import failed: %v", err)
		if errors.Is(err, ErrInvalidImport) {
			writeAPIError(w, http.StatusBadRequest, "invalid_import_data", "invalid import data")
			return
		}
		writeAPIError(w, http.StatusInternalServerError, "sync_storage_failed", "import storage failed")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"imported": inserted})
}

func (a *API) lease(w http.ResponseWriter, r *http.Request) {
	if !a.csrfValid(w, r) {
		return
	}
	var body struct {
		GameID   string `json:"gameId"`
		DeviceID string `json:"deviceId"`
		Takeover bool   `json:"takeover"`
	}
	if decodeJSON(w, r, &body) != nil {
		writeAPIError(w, http.StatusBadRequest, "invalid_lease_request", "invalid lease request")
		return
	}
	token, err := randomToken(32)
	if err != nil {
		log.Printf("account sync lease token generation failed: %v", err)
		writeAPIError(w, http.StatusInternalServerError, "token_generation_failed", "request failed")
		return
	}
	expires, err := a.store.AcquireLease(r.Context(), userFromContext(r).ID, body.GameID, body.DeviceID, hashToken(token), leaseTTL, body.Takeover)
	if errors.Is(err, ErrLeaseHeld) {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "game is active on another device", "code": "lease_held", "leaseExpiresAt": expires.UnixMilli()})
		return
	}
	if err != nil {
		log.Printf("account sync lease request failed: %v", err)
		writeAPIError(w, http.StatusInternalServerError, "sync_storage_failed", "lease storage failed")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"leaseToken": token, "expiresAt": expires.UnixMilli()})
}

func (a *API) putGame(w http.ResponseWriter, r *http.Request) {
	if !a.csrfValid(w, r) {
		return
	}
	var body struct {
		ExpectedVersion int64  `json:"expectedVersion"`
		DeviceID        string `json:"deviceId"`
		LeaseToken      string `json:"leaseToken"`
		Game            Game   `json:"game"`
	}
	if decodeJSON(w, r, &body) != nil || body.Game.ID != r.PathValue("gameID") || body.ExpectedVersion < 0 {
		writeAPIError(w, http.StatusBadRequest, "invalid_game_state", "invalid game state")
		return
	}
	current, err := a.store.PutGame(r.Context(), userFromContext(r).ID, body.Game, body.ExpectedVersion, body.DeviceID, hashToken(body.LeaseToken))
	if errors.Is(err, ErrConflict) {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "game changed on another device", "code": "version_conflict", "current": current})
		return
	}
	if errors.Is(err, ErrLeaseRequired) {
		writeAPIError(w, http.StatusConflict, "lease_required", "active game lease required")
		return
	}
	if err != nil {
		log.Printf("account sync game update failed: %v", err)
		if errors.Is(err, ErrInvalidGame) {
			writeAPIError(w, http.StatusBadRequest, "invalid_game_state", "invalid game state")
			return
		}
		writeAPIError(w, http.StatusInternalServerError, "sync_storage_failed", "game storage failed")
		return
	}
	writeJSON(w, http.StatusOK, current)
}

func (a *API) authenticate(w http.ResponseWriter, r *http.Request) (User, bool, error) {
	cookie, err := r.Cookie(sessionCookie)
	if err != nil || cookie.Value == "" {
		return User{}, false, nil
	}
	now := time.Now()
	user, expires, refreshCookie, err := a.store.TouchSession(r.Context(), hashToken(cookie.Value), now, sessionTTL, sessionRefreshInterval)
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			return User{}, false, nil
		}
		log.Printf("account session lookup failed: %v", err)
		return User{}, false, err
	}
	if refreshCookie {
		setSessionCookie(w, cookie.Value, expires)
		if csrf, err := r.Cookie(csrfCookie); err == nil && csrf.Value != "" {
			setCSRFCookie(w, csrf.Value, expires)
		}
	}
	return user, true, nil
}

func (a *API) createSession(w http.ResponseWriter, r *http.Request, user User) error {
	token, err := randomToken(32)
	if err != nil {
		return err
	}
	expires := time.Now().Add(sessionTTL)
	if err := a.store.CreateSession(r.Context(), hashToken(token), user.ID, expires); err != nil {
		return err
	}
	setSessionCookie(w, token, expires)
	if csrf, err := r.Cookie(csrfCookie); err == nil && csrf.Value != "" {
		setCSRFCookie(w, csrf.Value, expires)
	}
	return nil
}

func setSessionCookie(w http.ResponseWriter, token string, expires time.Time) {
	http.SetCookie(w, &http.Cookie{Name: sessionCookie, Value: token, Path: "/", Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode, Expires: expires, MaxAge: max(1, int(time.Until(expires).Seconds()))})
}

func setCSRFCookie(w http.ResponseWriter, token string, expires time.Time) {
	http.SetCookie(w, &http.Cookie{Name: csrfCookie, Value: token, Path: "/", Secure: true, SameSite: http.SameSiteStrictMode, Expires: expires, MaxAge: max(1, int(time.Until(expires).Seconds()))})
}

func (a *API) csrfValid(w http.ResponseWriter, r *http.Request) bool {
	cookie, cookieErr := r.Cookie(csrfCookie)
	header := r.Header.Get("X-CSRF-Token")
	if cookieErr != nil || len(cookie.Value) < 32 || len(header) != len(cookie.Value) || subtle.ConstantTimeCompare([]byte(header), []byte(cookie.Value)) != 1 || !sameOrigin(r) {
		writeAPIError(w, http.StatusForbidden, "csrf_failed", "request verification failed")
		return false
	}
	return true
}

func sameOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	return err == nil && (u.Scheme == "https" || u.Scheme == "http") && strings.EqualFold(u.Host, r.Host)
}

func (a *API) allowAttempt(ip string) bool {
	now := time.Now()
	a.mu.Lock()
	defer a.mu.Unlock()
	for key, window := range a.loginLimits {
		if now.Sub(window.start) >= 10*time.Minute {
			delete(a.loginLimits, key)
		}
	}
	window := a.loginLimits[ip]
	if window.start.IsZero() || now.Sub(window.start) >= 10*time.Minute {
		window = limitWindow{start: now}
	}
	if window.count >= 10 {
		return false
	}
	window.count++
	a.loginLimits[ip] = window
	return true
}

func clientIP(r *http.Request) string {
	ip, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil {
		return ip
	}
	return r.RemoteAddr
}

// Password operations use substantial memory. Share a slot across login and
// registration so concurrent requests cannot multiply the Argon2id allocation.
func (a *API) acquirePasswordSlot(w http.ResponseWriter) bool {
	select {
	case a.passwordGate <- struct{}{}:
		return true
	default:
		w.Header().Set("Retry-After", "1")
		writeAPIError(w, http.StatusTooManyRequests, "rate_limited", "try later")
		return false
	}
}

func hashPassword(password string) (string, error) {
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	const memory, iterations, parallelism, keyLength = 64 * 1024, 3, uint8(2), uint32(32)
	derived := argon2.IDKey([]byte(password), salt, iterations, memory, parallelism, keyLength)
	return "$argon2id$v=19$m=" + strconv.Itoa(memory) + ",t=" + strconv.Itoa(int(iterations)) + ",p=" + strconv.Itoa(int(parallelism)) + "$" + base64.RawStdEncoding.EncodeToString(salt) + "$" + base64.RawStdEncoding.EncodeToString(derived), nil
}

func verifyPassword(encoded, password string) bool {
	parts := strings.Split(encoded, "$")
	if len(parts) != 6 || parts[1] != "argon2id" || parts[2] != "v=19" {
		return false
	}
	var memory, iterations, parallelism uint32
	if _, err := fmt.Sscanf(parts[3], "m=%d,t=%d,p=%d", &memory, &iterations, &parallelism); err != nil || memory < 8*1024 || memory > 256*1024 || iterations < 1 || iterations > 10 || parallelism < 1 || parallelism > 8 {
		return false
	}
	salt, err1 := base64.RawStdEncoding.DecodeString(parts[4])
	want, err2 := base64.RawStdEncoding.DecodeString(parts[5])
	if err1 != nil || err2 != nil || len(salt) < 16 || len(want) < 16 || len(want) > 64 {
		return false
	}
	got := argon2.IDKey([]byte(password), salt, iterations, memory, uint8(parallelism), uint32(len(want)))
	return subtle.ConstantTimeCompare(got, want) == 1
}

func randomToken(size int) (string, error) {
	bytes := make([]byte, size)
	if _, err := rand.Read(bytes); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(bytes), nil
}

func hashToken(token string) []byte {
	sum := sha256.Sum256([]byte(token))
	return sum[:]
}

func decodeJSON(w http.ResponseWriter, r *http.Request, target any) error {
	return decodeJSONLimit(w, r, target, 2<<20)
}

func decodeJSONLimit(w http.ResponseWriter, r *http.Request, target any, limit int64) error {
	r.Body = http.MaxBytesReader(w, r.Body, limit)
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	err := decoder.Decode(target)
	if err == nil {
		var trailing any
		if decoder.Decode(&trailing) != io.EOF {
			return errors.New("request must contain one JSON value")
		}
	}
	return err
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func writeAPIError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]string{"error": message, "code": code})
}
