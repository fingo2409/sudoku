package web

import (
	"context"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"html/template"
	"io/fs"
	"log"
	"net"
	"net/http"
	"runtime/debug"
	"strings"
	"sync"
	"time"

	"sudoku/internal/accounts"
	"sudoku/internal/sudoku"
	assets "sudoku/web"
)

//go:embed templates/*.html
var files embed.FS

type Server struct {
	legal        legalConfig
	robots       robotsConfig
	templates    *template.Template
	static       http.Handler
	buildID      string
	locales      map[string]map[string]string
	localeTree   map[string]map[string]any
	localeJSON   map[string][]byte
	generation   chan struct{}
	batchLimit   chan struct{}
	mu           sync.Mutex
	requests     map[string]rateWindow
	accountStore *accounts.Store
	accountAPI   *accounts.API
}

type pageData struct {
	Language string
	Texts    map[string]any
	View     string
	Legal    legalConfig
}

type rateWindow struct {
	start time.Time
	count int
}

func New() (*Server, error) {
	return NewWithDatabase(":memory:")
}

const defaultLanguage = "en"

func NewWithDatabase(databasePath string) (*Server, error) {
	t, err := template.ParseFS(files, "templates/*.html")
	if err != nil {
		return nil, err
	}
	staticFS, err := fs.Sub(assets.Files, "static")
	if err != nil {
		return nil, err
	}
	locales := make(map[string]map[string]string, 2)
	localeTree := make(map[string]map[string]any, 2)
	localeJSON := make(map[string][]byte, 2)
	for _, language := range []string{"de", "en"} {
		path := "locales/" + language + ".json"
		data, err := assets.Files.ReadFile(path)
		if err != nil {
			return nil, err
		}
		var nested map[string]any
		if err := json.Unmarshal(data, &nested); err != nil {
			return nil, err
		}
		messages := make(map[string]string)
		if err := flattenMessages("", nested, messages); err != nil {
			return nil, err
		}
		locales[language] = messages
		localeTree[language] = nested
		localeJSON[language] = data
	}
	applyLocaleFallback(localeTree["de"], localeTree[defaultLanguage])
	for key, value := range locales[defaultLanguage] {
		if _, ok := locales["de"][key]; !ok {
			locales["de"][key] = value
		}
	}
	buildID, err := buildFingerprint()
	if err != nil {
		return nil, fmt.Errorf("fingerprint web assets: %w", err)
	}
	accountStore, err := accounts.Open(context.Background(), databasePath)
	if err != nil {
		return nil, err
	}
	return &Server{
		legal:        loadLegalConfig(),
		robots:       loadRobotsConfig(),
		templates:    t,
		static:       http.FileServer(http.FS(staticFS)),
		buildID:      buildID,
		locales:      locales,
		localeTree:   localeTree,
		localeJSON:   localeJSON,
		generation:   make(chan struct{}, 4),
		batchLimit:   make(chan struct{}, 2),
		requests:     make(map[string]rateWindow),
		accountStore: accountStore,
		accountAPI:   accounts.NewAPI(accountStore),
	}, nil
}

func (s *Server) Close() error {
	if s.accountStore != nil {
		return s.accountStore.Close()
	}
	return nil
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /", s.home)
	mux.HandleFunc("GET /stats", s.home)
	mux.HandleFunc("GET /settings", s.home)
	mux.HandleFunc("GET /imprint", s.legalPage)
	mux.HandleFunc("GET /privacy", s.legalPage)
	mux.HandleFunc("GET /api/sudoku", s.newSudoku)
	mux.HandleFunc("GET /api/sudoku/batch", s.newSudokuBatch)
	mux.HandleFunc("GET /manifest.webmanifest", s.manifest)
	mux.HandleFunc("GET /locales/{locale}", s.locale)
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok\n"))
	})
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		if err := s.accountStore.Ping(r.Context()); err != nil {
			log.Printf("readiness check failed: %v", err)
			http.Error(w, "not ready", http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ready\n"))
	})
	s.accountAPI.Register(mux)
	mux.HandleFunc("GET /static/sw.js", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Service-Worker-Allowed", "/")
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		script, err := assets.Files.ReadFile("static/sw.js")
		if err != nil {
			http.Error(w, "service worker unavailable", http.StatusInternalServerError)
			return
		}
		_, _ = w.Write([]byte(strings.ReplaceAll(string(script), "__BUILD_ID__", s.buildID)))
	})
	mux.HandleFunc("GET /views/{name}", s.view)
	mux.Handle("GET /static/", noCache(http.StripPrefix("/static/", s.static)))
	return recoverHTTP(securityHeaders(mux))
}

func buildFingerprint() (string, error) {
	hash := sha256.New()
	for _, source := range []struct {
		name string
		fsys fs.FS
	}{
		{name: "web", fsys: assets.Files},
		{name: "templates", fsys: files},
	} {
		if err := fs.WalkDir(source.fsys, ".", func(path string, entry fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if entry.IsDir() {
				return nil
			}
			content, err := fs.ReadFile(source.fsys, path)
			if err != nil {
				return err
			}
			_, _ = hash.Write([]byte(source.name + "/" + path + "\x00"))
			_, _ = hash.Write(content)
			return nil
		}); err != nil {
			return "", err
		}
	}
	return hex.EncodeToString(hash.Sum(nil)[:12]), nil
}

func recoverHTTP(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if recovered := recover(); recovered != nil {
				log.Printf("recovered HTTP handler panic (%T): %s", recovered, debug.Stack())
				if strings.HasPrefix(r.URL.Path, "/api/") {
					w.Header().Set("Content-Type", "application/json; charset=utf-8")
					w.Header().Set("Cache-Control", "no-store")
					w.WriteHeader(http.StatusInternalServerError)
					_ = json.NewEncoder(w).Encode(map[string]string{
						"error": "internal server error",
						"code":  "internal_error",
					})
					return
				}
				http.Error(w, "internal server error", http.StatusInternalServerError)
			}
		}()
		next.ServeHTTP(w, r)
	})
}

func (s *Server) home(w http.ResponseWriter, r *http.Request) {
	view := map[string]string{
		"/":         "game",
		"/stats":    "stats",
		"/settings": "settings",
	}[r.URL.Path]
	if view == "" {
		http.NotFound(w, r)
		return
	}
	language := s.requestLanguage(r)
	s.renderPage(w, language, view)
}

func (s *Server) view(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	if name != "game" && name != "stats" && name != "settings" {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	language := s.requestLanguage(r)
	w.Header().Set("Content-Language", language)
	if r.Header.Get("HX-Request") != "true" {
		s.renderPage(w, language, name)
		return
	}
	setRobotsHeader(w, s.robots.global)
	if err := s.templates.ExecuteTemplate(w, name+".html", pageData{Language: language, Texts: s.localeTree[language]}); err != nil {
		http.Error(w, "template error", http.StatusInternalServerError)
	}
}

func (s *Server) renderPage(w http.ResponseWriter, language, view string) {
	setRobotsHeader(w, s.robots.global)
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Content-Language", language)
	if err := s.templates.ExecuteTemplate(w, "layout.html", pageData{
		Language: language,
		Texts:    s.localeTree[language],
		View:     view,
		Legal:    s.legal,
	}); err != nil {
		http.Error(w, "template error", http.StatusInternalServerError)
	}
}

func noCache(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-cache")
		next.ServeHTTP(w, r)
	})
}

func (s *Server) locale(w http.ResponseWriter, r *http.Request) {
	language := strings.TrimSuffix(r.PathValue("locale"), ".json")
	data, ok := s.localeJSON[language]
	if !ok {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Content-Language", language)
	w.Header().Set("Cache-Control", "no-cache")
	_, _ = w.Write(data)
}

func (s *Server) manifest(w http.ResponseWriter, r *http.Request) {
	language, ok := supportedLanguage(r.URL.Query().Get("lang"))
	if !ok {
		language = s.requestLanguage(r)
	}
	messages := s.locales[language]
	manifest := map[string]any{
		"lang":             language,
		"name":             messages["app.title"],
		"short_name":       messages["app.title"],
		"description":      messages["app.description"],
		"start_url":        "/",
		"scope":            "/",
		"display":          "standalone",
		"background_color": "#f4f6f2",
		"theme_color":      "#f4f6f2",
		"icons": []map[string]string{
			{"src": "/static/icons/icon.svg", "sizes": "any", "type": "image/svg+xml", "purpose": "any"},
			{"src": "/static/icons/icon-192.png?v=2", "sizes": "192x192", "type": "image/png", "purpose": "any maskable"},
			{"src": "/static/icons/icon-512.png?v=2", "sizes": "512x512", "type": "image/png", "purpose": "any maskable"},
		},
	}
	w.Header().Set("Content-Type", "application/manifest+json; charset=utf-8")
	w.Header().Set("Content-Language", language)
	w.Header().Set("Cache-Control", "no-cache")
	_ = json.NewEncoder(w).Encode(manifest)
}

func (s *Server) requestLanguage(r *http.Request) string {
	if language, ok := supportedLanguage(r.Header.Get("X-Language")); ok {
		return language
	}
	for _, preferred := range strings.Split(r.Header.Get("Accept-Language"), ",") {
		languagePart, _, _ := strings.Cut(strings.TrimSpace(preferred), ";")
		if language, ok := supportedLanguage(languagePart); ok {
			return language
		}
	}
	return defaultLanguage
}

func supportedLanguage(value string) (string, bool) {
	value = strings.ToLower(strings.TrimSpace(value))
	value, _, _ = strings.Cut(value, "-")
	value, _, _ = strings.Cut(value, "_")
	return value, value == "de" || value == "en"
}

func flattenMessages(prefix string, value any, messages map[string]string) error {
	switch value := value.(type) {
	case map[string]any:
		for key, nested := range value {
			path := key
			if prefix != "" {
				path = prefix + "." + key
			}
			if err := flattenMessages(path, nested, messages); err != nil {
				return err
			}
		}
	case string:
		messages[prefix] = value
	default:
		return fmt.Errorf("locale entry %q must be a string or object", prefix)
	}
	return nil
}

func applyLocaleFallback(messages, fallback map[string]any) {
	for key, value := range fallback {
		switch localized := messages[key].(type) {
		case nil:
			messages[key] = value
		case map[string]any:
			if nested, ok := value.(map[string]any); ok {
				applyLocaleFallback(localized, nested)
			}
		}
	}
}

type apiResponse struct {
	Puzzle     string            `json:"puzzle"`
	Solution   string            `json:"solution"`
	Difficulty sudoku.Difficulty `json:"difficulty"`
}

type batchAPIResponse struct {
	Puzzles []apiResponse `json:"puzzles"`
}

func (s *Server) newSudoku(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	d, err := sudoku.ParseDifficulty(r.URL.Query().Get("difficulty"))
	if err != nil {
		http.Error(w, "difficulty must be easy, medium, hard or expert", http.StatusBadRequest)
		return
	}
	if !s.allow(r.RemoteAddr) {
		http.Error(w, "generation rate limit exceeded", http.StatusTooManyRequests)
		return
	}
	select {
	case s.generation <- struct{}{}:
		defer func() { <-s.generation }()
	default:
		http.Error(w, "generator busy", http.StatusServiceUnavailable)
		return
	}
	p, err := sudoku.Generate(d)
	if err != nil {
		log.Printf("generate sudoku: %v", err)
		http.Error(w, "could not generate puzzle", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(apiResponse{p.Puzzle.String(), p.Solution.String(), p.Difficulty})
}

func (s *Server) newSudokuBatch(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	d, err := sudoku.ParseDifficulty(r.URL.Query().Get("difficulty"))
	if err != nil {
		http.Error(w, "difficulty must be easy, medium, hard or expert", http.StatusBadRequest)
		return
	}
	count := 1
	if raw := r.URL.Query().Get("count"); raw != "" {
		if _, err := fmt.Sscan(raw, &count); err != nil || fmt.Sprint(count) != raw {
			http.Error(w, "count must be an integer from 1 to 20", http.StatusBadRequest)
			return
		}
	}
	if count < 1 || count > 20 {
		http.Error(w, "count must be an integer from 1 to 20", http.StatusBadRequest)
		return
	}
	if !s.allow(r.RemoteAddr) {
		http.Error(w, "generation rate limit exceeded", http.StatusTooManyRequests)
		return
	}
	select {
	case s.batchLimit <- struct{}{}:
		defer func() { <-s.batchLimit }()
	default:
		http.Error(w, "batch generator busy", http.StatusServiceUnavailable)
		return
	}
	select {
	case s.generation <- struct{}{}:
		defer func() { <-s.generation }()
	default:
		http.Error(w, "generator busy", http.StatusServiceUnavailable)
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	defer cancel()
	response := batchAPIResponse{Puzzles: make([]apiResponse, 0, count)}
	seen := make(map[string]struct{}, count)
	for attempts := 0; len(response.Puzzles) < count && attempts < count*2+4; attempts++ {
		if err := ctx.Err(); err != nil {
			return
		}
		puzzle, err := sudoku.Generate(d)
		if err != nil {
			log.Printf("generate sudoku batch: %v", err)
			http.Error(w, "could not generate puzzles", http.StatusInternalServerError)
			return
		}
		if err := ctx.Err(); err != nil {
			return
		}
		fingerprint := puzzle.Puzzle.String()
		if puzzle.Difficulty != d {
			continue
		}
		if _, duplicate := seen[fingerprint]; duplicate {
			continue
		}
		seen[fingerprint] = struct{}{}
		response.Puzzles = append(response.Puzzles, apiResponse{
			Puzzle: puzzle.Puzzle.String(), Solution: puzzle.Solution.String(), Difficulty: puzzle.Difficulty,
		})
	}
	if len(response.Puzzles) != count {
		http.Error(w, "could not generate requested batch", http.StatusServiceUnavailable)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(response)
}

func (s *Server) allow(addr string) bool {
	if host, _, err := net.SplitHostPort(addr); err == nil {
		addr = host
	}
	now := time.Now()
	s.mu.Lock()
	defer s.mu.Unlock()
	for key, window := range s.requests {
		if now.Sub(window.start) > time.Minute {
			delete(s.requests, key)
		}
	}
	window, ok := s.requests[addr]
	if !ok || now.Sub(window.start) > time.Minute {
		window = rateWindow{start: now}
	}
	if window.count >= 20 {
		return false
	}
	window.count++
	s.requests[addr] = window
	return true
}

func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'")
		next.ServeHTTP(w, r)
	})
}
