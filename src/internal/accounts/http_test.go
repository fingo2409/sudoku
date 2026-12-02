package accounts

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func testAPI(t *testing.T) (*Store, http.Handler) {
	t.Helper()
	store, err := Open(context.Background(), ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	mux := http.NewServeMux()
	NewAPI(store).Register(mux)
	return store, mux
}

func csrfRequest(t *testing.T, handler http.Handler) (string, *http.Cookie) {
	t.Helper()
	request := httptest.NewRequest(http.MethodGet, "/api/auth/csrf", nil)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("csrf status=%d body=%s", response.Code, response.Body.String())
	}
	var body struct {
		Token string `json:"csrfToken"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	return body.Token, response.Result().Cookies()[0]
}

func requestWithCSRF(t *testing.T, handler http.Handler, method, path, payload string, token string, csrf *http.Cookie, session *http.Cookie) *httptest.ResponseRecorder {
	t.Helper()
	request := httptest.NewRequest(method, path, strings.NewReader(payload))
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("X-CSRF-Token", token)
	request.AddCookie(csrf)
	if session != nil {
		request.AddCookie(session)
	}
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	return response
}

func TestRegistrationLoginLogoutAndSessionCookieSecurity(t *testing.T) {
	store, handler := testAPI(t)
	csrf, csrfCookie := csrfRequest(t, handler)
	register := requestWithCSRF(t, handler, http.MethodPost, "/api/auth/register", `{"username":"Test_User","password":"a long secure password","passwordConfirmation":"a long secure password"}`, csrf, csrfCookie, nil)
	if register.Code != http.StatusCreated {
		t.Fatalf("register status=%d body=%s", register.Code, register.Body.String())
	}
	var session *http.Cookie
	for _, cookie := range register.Result().Cookies() {
		if cookie.Name == sessionCookie {
			session = cookie
		}
	}
	if session == nil || !session.HttpOnly || !session.Secure || session.SameSite != http.SameSiteLaxMode {
		t.Fatalf("session cookie attributes=%+v", session)
	}
	var hashCount int
	if err := store.db.QueryRow(`SELECT count(*) FROM sessions WHERE length(token_hash)=32`).Scan(&hashCount); err != nil || hashCount != 1 {
		t.Fatalf("session hash count=%d err=%v", hashCount, err)
	}
	var encodedHash string
	if err := store.db.QueryRow(`SELECT password_hash FROM users`).Scan(&encodedHash); err != nil || !strings.HasPrefix(encodedHash, "$argon2id$") {
		t.Fatalf("password hash=%q err=%v", encodedHash, err)
	}

	me := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/auth/me", nil)
	request.AddCookie(session)
	handler.ServeHTTP(me, request)
	if !strings.Contains(me.Body.String(), `"authenticated":true`) {
		t.Fatalf("session not accepted: %s", me.Body.String())
	}
	if len(me.Result().Cookies()) != 0 {
		t.Fatalf("active session cookie was unnecessarily renewed: %+v", me.Result().Cookies())
	}
	if _, err := store.db.Exec(`UPDATE sessions SET cookie_expires_at=? WHERE token_hash=?`, time.Now().Add(24*time.Hour).UnixMilli(), hashToken(session.Value)); err != nil {
		t.Fatal(err)
	}
	me = httptest.NewRecorder()
	request = httptest.NewRequest(http.MethodGet, "/api/auth/me", nil)
	request.AddCookie(session)
	handler.ServeHTTP(me, request)
	var renewed *http.Cookie
	for _, cookie := range me.Result().Cookies() {
		if cookie.Name == sessionCookie {
			renewed = cookie
		}
	}
	if renewed == nil || renewed.Value != session.Value || !renewed.HttpOnly || !renewed.Secure || renewed.SameSite != http.SameSiteLaxMode || time.Until(renewed.Expires) < 364*24*time.Hour {
		t.Fatalf("active session cookie was not safely renewed: %+v", renewed)
	}

	login := requestWithCSRF(t, handler, http.MethodPost, "/api/auth/login", `{"username":"test_user","password":"a long secure password"}`, csrf, csrfCookie, nil)
	if login.Code != http.StatusOK {
		t.Fatalf("login status=%d body=%s", login.Code, login.Body.String())
	}
	badLogin := requestWithCSRF(t, handler, http.MethodPost, "/api/auth/login", `{"username":"missing","password":"a long secure password"}`, csrf, csrfCookie, nil)
	if badLogin.Code != http.StatusUnauthorized || badLogin.Body.String() != loginFailureBody {
		t.Fatalf("generic login failure status=%d body=%s", badLogin.Code, badLogin.Body.String())
	}

	logout := requestWithCSRF(t, handler, http.MethodPost, "/api/auth/logout", `{}`, csrf, csrfCookie, session)
	if logout.Code != http.StatusOK {
		t.Fatalf("logout status=%d body=%s", logout.Code, logout.Body.String())
	}
	me = httptest.NewRecorder()
	request = httptest.NewRequest(http.MethodGet, "/api/auth/me", nil)
	request.AddCookie(session)
	handler.ServeHTTP(me, request)
	if !strings.Contains(me.Body.String(), `"authenticated":false`) {
		t.Fatalf("revoked session accepted: %s", me.Body.String())
	}
}

const loginFailureBody = "{\"code\":\"invalid_credentials\",\"error\":\"invalid credentials\"}\n"

func TestRegistrationAndLoginSharePasswordSlot(t *testing.T) {
	store, _ := testAPI(t)
	api := NewAPI(store)
	handler := http.NewServeMux()
	api.Register(handler)
	csrf, cookie := csrfRequest(t, handler)
	register := func() *httptest.ResponseRecorder {
		return requestWithCSRF(t, handler, http.MethodPost, "/api/auth/register",
			`{"username":"slot_user","password":"long password","passwordConfirmation":"long password"}`, csrf, cookie, nil)
	}
	if response := register(); response.Code != http.StatusCreated {
		t.Fatalf("register status=%d body=%s", response.Code, response.Body.String())
	}

	api.passwordGate <- struct{}{}
	defer func() { <-api.passwordGate }()
	for path, body := range map[string]string{
		"/api/auth/login":    `{"username":"slot_user","password":"long password"}`,
		"/api/auth/register": `{"username":"other_user","password":"long password","passwordConfirmation":"long password"}`,
	} {
		response := requestWithCSRF(t, handler, http.MethodPost, path, body, csrf, cookie, nil)
		if response.Code != http.StatusTooManyRequests || response.Header().Get("Retry-After") == "" {
			t.Errorf("%s status=%d headers=%v", path, response.Code, response.Header())
		}
	}
}

func TestAccountRegistrationValidationCSRFAndRateLimit(t *testing.T) {
	_, handler := testAPI(t)
	csrf, csrfCookie := csrfRequest(t, handler)
	missingCSRF := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/auth/register", strings.NewReader(`{"username":"csrf_user","password":"long password","passwordConfirmation":"long password"}`))
	request.Header.Set("Content-Type", "application/json")
	handler.ServeHTTP(missingCSRF, request)
	if missingCSRF.Code != http.StatusForbidden {
		t.Fatalf("missing CSRF status=%d", missingCSRF.Code)
	}
	badOrigin := httptest.NewRequest(http.MethodPost, "/api/auth/register", strings.NewReader(`{}`))
	badOrigin.Header.Set("Origin", "https://attacker.invalid")
	badOrigin.Header.Set("X-CSRF-Token", csrf)
	badOrigin.AddCookie(csrfCookie)
	badOriginResponse := httptest.NewRecorder()
	handler.ServeHTTP(badOriginResponse, badOrigin)
	if badOriginResponse.Code != http.StatusForbidden {
		t.Fatalf("cross-origin status=%d", badOriginResponse.Code)
	}

	badPassword := requestWithCSRF(t, handler, http.MethodPost, "/api/auth/register", `{"username":"csrf_user","password":"short","passwordConfirmation":"short"}`, csrf, csrfCookie, nil)
	if badPassword.Code != http.StatusBadRequest {
		t.Fatalf("weak password status=%d", badPassword.Code)
	}

	api := NewAPI(func() *Store {
		store, _ := Open(context.Background(), ":memory:")
		t.Cleanup(func() { _ = store.Close() })
		return store
	}())
	for i := 0; i < 10; i++ {
		if !api.allowAttempt("192.0.2.1") {
			t.Fatalf("attempt %d was unexpectedly limited", i+1)
		}
	}
	if api.allowAttempt("192.0.2.1") {
		t.Fatal("11th authentication attempt was not rate limited")
	}
	if !api.allowAttempt("192.0.2.2") {
		t.Fatal("separate client IP was rate limited")
	}
}

func TestAccountDeletionRemovesServerDataOnly(t *testing.T) {
	store, handler := testAPI(t)
	csrf, csrfCookie := csrfRequest(t, handler)
	register := requestWithCSRF(t, handler, http.MethodPost, "/api/auth/register", `{"username":"delete_me","password":"a long secure password","passwordConfirmation":"a long secure password"}`, csrf, csrfCookie, nil)
	var session *http.Cookie
	for _, cookie := range register.Result().Cookies() {
		if cookie.Name == sessionCookie {
			session = cookie
		}
	}
	if register.Code != http.StatusCreated || session == nil {
		t.Fatalf("register status=%d session=%v", register.Code, session != nil)
	}
	var userID int64
	if err := store.db.QueryRow(`SELECT id FROM users WHERE username_key='delete_me'`).Scan(&userID); err != nil {
		t.Fatal(err)
	}
	if _, err := store.PutImport(context.Background(), userID, "local-import-delete01", json.RawMessage(`{"played":4}`), nil); err != nil {
		t.Fatal(err)
	}
	response := requestWithCSRF(t, handler, http.MethodDelete, "/api/auth/account", `{}`, csrf, csrfCookie, session)
	if response.Code != http.StatusOK {
		t.Fatalf("delete status=%d body=%s", response.Code, response.Body.String())
	}
	for table, column := range map[string]string{"users": "id", "sessions": "user_id", "imports": "user_id", "games": "user_id", "game_leases": "user_id"} {
		var count int
		if err := store.db.QueryRow(`SELECT count(*) FROM `+table+` WHERE `+column+`=?`, userID).Scan(&count); err != nil || count != 0 {
			t.Errorf("%s rows after delete=%d err=%v", table, count, err)
		}
	}
}

func TestAuthenticatedSyncAPIUsesCSRFLeasesVersionsAndStats(t *testing.T) {
	store, handler := testAPI(t)
	ctx := context.Background()
	hash, err := hashPassword("a long secure password")
	if err != nil {
		t.Fatal(err)
	}
	user, err := store.CreateUser(ctx, "sync_api_user", hash)
	if err != nil {
		t.Fatal(err)
	}
	rawSession := "sync-api-session-secret"
	if err := store.CreateSession(ctx, hashToken(rawSession), user.ID, time.Now().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	session := &http.Cookie{Name: sessionCookie, Value: rawSession}
	csrf, csrfCookie := csrfRequest(t, handler)
	game := testGame("game-sync-api-0001")

	lease := requestWithCSRF(t, handler, http.MethodPost, "/api/sync/lease", `{"gameId":"game-sync-api-0001","deviceId":"device-sync-0001"}`, csrf, csrfCookie, session)
	if lease.Code != http.StatusOK {
		t.Fatalf("lease status=%d body=%s", lease.Code, lease.Body.String())
	}
	var leaseBody struct {
		Token string `json:"leaseToken"`
	}
	if err := json.Unmarshal(lease.Body.Bytes(), &leaseBody); err != nil {
		t.Fatal(err)
	}
	encode := func(expected int64, game Game) string {
		data, _ := json.Marshal(map[string]any{
			"expectedVersion": expected,
			"deviceId":        "device-sync-0001",
			"leaseToken":      leaseBody.Token,
			"game":            game,
		})
		return string(data)
	}
	put := requestWithCSRF(t, handler, http.MethodPut, "/api/sync/games/game-sync-api-0001", encode(0, game), csrf, csrfCookie, session)
	if put.Code != http.StatusOK || !strings.Contains(put.Body.String(), `"version":1`) {
		t.Fatalf("put status=%d body=%s", put.Code, put.Body.String())
	}
	stale := requestWithCSRF(t, handler, http.MethodPut, "/api/sync/games/game-sync-api-0001", encode(0, game), csrf, csrfCookie, session)
	if stale.Code != http.StatusConflict || !strings.Contains(stale.Body.String(), `"version":1`) {
		t.Fatalf("stale update status=%d body=%s", stale.Code, stale.Body.String())
	}

	missingCSRF := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/sync/lease", strings.NewReader(`{"gameId":"game-sync-api-0001","deviceId":"device-sync-0001"}`))
	request.AddCookie(session)
	handler.ServeHTTP(missingCSRF, request)
	if missingCSRF.Code != http.StatusForbidden {
		t.Fatalf("sync mutation without CSRF status=%d", missingCSRF.Code)
	}

	get := httptest.NewRecorder()
	request = httptest.NewRequest(http.MethodGet, "/api/sync", nil)
	request.AddCookie(session)
	handler.ServeHTTP(get, request)
	if get.Code != http.StatusOK || !strings.Contains(get.Body.String(), "game-sync-api-0001") {
		t.Fatalf("snapshot status=%d body=%s", get.Code, get.Body.String())
	}
}

func TestSyncImportAcceptsLocalStorageSizedPayloadAndReportsLegacyFields(t *testing.T) {
	store, handler := testAPI(t)
	ctx := context.Background()
	user, err := store.CreateUser(ctx, "large_import_user", "hash")
	if err != nil {
		t.Fatal(err)
	}
	sessionToken := "large-import-session-token"
	if err := store.CreateSession(ctx, hashToken(sessionToken), user.ID, time.Now().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	session := &http.Cookie{Name: sessionCookie, Value: sessionToken}
	csrf, csrfCookie := csrfRequest(t, handler)

	largeStats := json.RawMessage(`{"played":0,"padding":"` + strings.Repeat("x", 3<<20) + `"}`)
	largePayload, err := json.Marshal(map[string]any{
		"importId": "large-local-import-0001",
		"stats":    largeStats,
		"games":    []Game{},
	})
	if err != nil {
		t.Fatal(err)
	}
	accepted := requestWithCSRF(t, handler, http.MethodPost, "/api/sync/import", string(largePayload), csrf, csrfCookie, session)
	if accepted.Code != http.StatusOK {
		t.Fatalf("3 MiB local import status=%d body=%s", accepted.Code, accepted.Body.String())
	}

	legacyGame := testGame("legacy-game-import-0001")
	legacyGameJSON, err := json.Marshal(legacyGame)
	if err != nil {
		t.Fatal(err)
	}
	var legacyGameFields map[string]any
	if err := json.Unmarshal(legacyGameJSON, &legacyGameFields); err != nil {
		t.Fatal(err)
	}
	legacyGameFields["history"] = map[string]any{"undo": []any{map[string]any{"old": true}}}
	legacyGameFields["elapsedMs"] = 144096.80000000447
	olderGameFields, err := gameFields(testGame("older-game-import-0001"))
	if err != nil {
		t.Fatal(err)
	}
	delete(olderGameFields, "updatedAt")
	delete(olderGameFields, "version")
	legacyPayload, err := json.Marshal(map[string]any{
		"importId": "legacy-local-import-0001",
		"stats":    json.RawMessage(`{"played":0}`),
		"games":    []any{legacyGameFields, olderGameFields},
	})
	if err != nil {
		t.Fatal(err)
	}
	accepted = requestWithCSRF(t, handler, http.MethodPost, "/api/sync/import", string(legacyPayload), csrf, csrfCookie, session)
	if accepted.Code != http.StatusOK {
		t.Fatalf("legacy fractional game import status=%d body=%s", accepted.Code, accepted.Body.String())
	}
	snapshot, err := store.Snapshot(ctx, user.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshot.Games) != 2 {
		t.Fatalf("legacy elapsedMs was not normalized: %+v", snapshot.Games)
	}
	for _, game := range snapshot.Games {
		if game.ID == "legacy-game-import-0001" && game.ElapsedMs != 144096 {
			t.Fatalf("legacy fractional elapsedMs=%d, want 144096", game.ElapsedMs)
		}
		if game.ID == "older-game-import-0001" && game.ElapsedMs != 12500 {
			t.Fatalf("integer elapsedMs=%d, want 12500", game.ElapsedMs)
		}
	}
}

func gameFields(game Game) (map[string]any, error) {
	encoded, err := json.Marshal(game)
	if err != nil {
		return nil, err
	}
	var fields map[string]any
	if err := json.Unmarshal(encoded, &fields); err != nil {
		return nil, err
	}
	return fields, nil
}

func TestImportRejectsInvalidElapsedMilliseconds(t *testing.T) {
	for _, raw := range []string{`-1`, `1e999`, `3153600000001`, `"144096"`, `null`} {
		t.Run(raw, func(t *testing.T) {
			var game Game
			payload := `{"id":"valid-game-id","elapsedMs":` + raw + `}`
			if err := json.Unmarshal([]byte(payload), &game); err == nil {
				t.Fatalf("elapsedMs %s unexpectedly accepted", raw)
			}
		})
	}
}

func TestSyncImportReturnsControlledPayloadAndStorageErrors(t *testing.T) {
	store, handler := testAPI(t)
	user, err := store.CreateUser(context.Background(), "sync_error_user", "hash")
	if err != nil {
		t.Fatal(err)
	}
	sessionToken := "sync-error-session-token"
	if err := store.CreateSession(context.Background(), hashToken(sessionToken), user.ID, time.Now().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	session := &http.Cookie{Name: sessionCookie, Value: sessionToken}
	csrf, csrfCookie := csrfRequest(t, handler)

	for attempt := 0; attempt < 3; attempt++ {
		invalid := requestWithCSRF(t, handler, http.MethodPost, "/api/sync/import", `{"broken":`, csrf, csrfCookie, session)
		if invalid.Code != http.StatusBadRequest || !strings.Contains(invalid.Body.String(), "invalid_import_payload") {
			t.Fatalf("invalid JSON status=%d body=%s", invalid.Code, invalid.Body.String())
		}
	}

	large := `{"importId":"oversized-import-0001","stats":{"padding":"` + strings.Repeat("x", (4<<20)+1) + `"},"games":[]}`
	tooLarge := requestWithCSRF(t, handler, http.MethodPost, "/api/sync/import", large, csrf, csrfCookie, session)
	if tooLarge.Code != http.StatusRequestEntityTooLarge || !strings.Contains(tooLarge.Body.String(), "payload_too_large") {
		t.Fatalf("oversized payload status=%d body=%s", tooLarge.Code, tooLarge.Body.String())
	}

	if _, err := store.db.Exec(`CREATE TRIGGER reject_import BEFORE INSERT ON imports BEGIN SELECT RAISE(ABORT, 'test storage error'); END`); err != nil {
		t.Fatal(err)
	}
	payload := `{"importId":"storage-error-import-0001","stats":{"played":0},"games":[]}`
	storageFailure := requestWithCSRF(t, handler, http.MethodPost, "/api/sync/import", payload, csrf, csrfCookie, session)
	if storageFailure.Code != http.StatusInternalServerError || !strings.Contains(storageFailure.Body.String(), "sync_storage_failed") {
		t.Fatalf("storage failure status=%d body=%s", storageFailure.Code, storageFailure.Body.String())
	}
}

func TestSyncImportRejectsConcurrentRequestsWithRetryableStatus(t *testing.T) {
	store, err := Open(context.Background(), ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	api := NewAPI(store)
	api.importGate <- struct{}{}
	mux := http.NewServeMux()
	api.Register(mux)
	user, err := store.CreateUser(context.Background(), "sync_gate_user", "hash")
	if err != nil {
		t.Fatal(err)
	}
	sessionToken := "sync-gate-session-token"
	if err := store.CreateSession(context.Background(), hashToken(sessionToken), user.ID, time.Now().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	session := &http.Cookie{Name: sessionCookie, Value: sessionToken}
	csrf, csrfCookie := csrfRequest(t, mux)
	response := requestWithCSRF(t, mux, http.MethodPost, "/api/sync/import", `{}`, csrf, csrfCookie, session)
	if response.Code != http.StatusTooManyRequests || response.Header().Get("Retry-After") == "" {
		t.Fatalf("concurrent import status=%d headers=%v body=%s", response.Code, response.Header(), response.Body.String())
	}
}
