package web

import (
	"context"
	"encoding/json"
	"image/png"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"sudoku/internal/sudoku"
)

func TestHTTPRoutes(t *testing.T) {
	s, err := New()
	if err != nil {
		t.Fatal(err)
	}
	h := s.Handler()
	var r *http.Request
	var w *httptest.ResponseRecorder
	for _, path := range []string{
		"/", "/stats", "/settings", "/views/stats", "/views/settings", "/healthz", "/readyz",
		"/locales/de.json", "/locales/en.json",
		"/manifest.webmanifest?lang=de", "/manifest.webmanifest?lang=en",
		"/static/css/style.css", "/static/vendor/htmx.min.js",
		"/static/js/app.js", "/static/js/game.js", "/static/js/i18n.js", "/static/js/accounts.js", "/static/js/account-sync.js",
		"/static/js/id.js", "/static/js/navigation.js", "/static/js/storage.js", "/static/js/timer.js",
		"/static/js/offline.js", "/static/sw.js", "/static/icons/icon.svg",
		"/static/icons/apple-touch-icon.png?v=2", "/static/icons/icon-192.png?v=2",
		"/static/icons/icon-512.png?v=2",
	} {
		r = httptest.NewRequest("GET", path, nil)
		w = httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != 200 {
			t.Errorf("GET %s: status %d", path, w.Code)
		}
	}
	r = httptest.NewRequest("GET", "/static/sw.js", nil)
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 200 || w.Header().Get("Service-Worker-Allowed") != "/" {
		t.Fatalf("service worker route status=%d scope=%q", w.Code, w.Header().Get("Service-Worker-Allowed"))
	}
	for _, tc := range []struct {
		path   string
		status int
	}{{"/api/sudoku?difficulty=invalid", 400}, {"/not-found", 404}} {
		r = httptest.NewRequest("GET", tc.path, nil)
		w = httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != tc.status {
			t.Errorf("GET %s: status %d want %d", tc.path, w.Code, tc.status)
		}
	}
	r = httptest.NewRequest("GET", "/api/sudoku?difficulty=easy", nil)
	r.RemoteAddr = "192.0.2.10:1234"
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 200 {
		t.Fatalf("API status %d: %s", w.Code, w.Body.String())
	}
	if w.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("API response is cacheable")
	}
	var payload struct{ Puzzle, Solution, Difficulty string }
	if err := json.Unmarshal(w.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if len(payload.Puzzle) != 81 || len(payload.Solution) != 81 || payload.Difficulty == "" {
		t.Fatalf("unexpected API response: %+v", payload)
	}
}

func TestRecoveryAndStaticSecurityCachingHeaders(t *testing.T) {
	panicHandler := recoverHTTP(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		panic("private request data must not appear in response")
	}))
	panicResponse := httptest.NewRecorder()
	panicHandler.ServeHTTP(panicResponse, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	if panicResponse.Code != http.StatusInternalServerError || strings.Contains(panicResponse.Body.String(), "private request data") {
		t.Fatalf("panic response status=%d body=%s", panicResponse.Code, panicResponse.Body.String())
	}
	apiPanicHandler := recoverHTTP(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		panic("private request data must not appear in response")
	}))
	apiPanicResponse := httptest.NewRecorder()
	apiPanicHandler.ServeHTTP(apiPanicResponse, httptest.NewRequest(http.MethodPost, "/api/sync/import", nil))
	if apiPanicResponse.Code != http.StatusInternalServerError || !strings.Contains(apiPanicResponse.Body.String(), `"code":"internal_error"`) {
		t.Fatalf("API panic response status=%d body=%s", apiPanicResponse.Code, apiPanicResponse.Body.String())
	}

	server, err := New()
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	for _, path := range []string{"/", "/static/sw.js", "/static/js/app.js", "/static/css/style.css"} {
		response := httptest.NewRecorder()
		server.Handler().ServeHTTP(response, httptest.NewRequest(http.MethodGet, path, nil))
		if response.Code != http.StatusOK {
			t.Fatalf("GET %s status=%d", path, response.Code)
		}
		if response.Header().Get("Cache-Control") != "no-cache" {
			t.Errorf("GET %s Cache-Control=%q", path, response.Header().Get("Cache-Control"))
		}
		if path == "/static/sw.js" && (!strings.Contains(response.Body.String(), server.buildID) || strings.Contains(response.Body.String(), "__BUILD_ID__")) {
			t.Fatalf("service worker build fingerprint was not injected")
		}
		csp := response.Header().Get("Content-Security-Policy")
		if !strings.Contains(csp, "style-src 'self'") || strings.Contains(csp, "unsafe-inline") {
			t.Errorf("unexpected CSP: %s", csp)
		}
	}
}

func TestSudokuBatchAPI(t *testing.T) {
	server, err := New()
	if err != nil {
		t.Fatal(err)
	}
	handler := server.Handler()
	for _, difficulty := range []string{"easy", "medium", "hard", "expert"} {
		t.Run(difficulty, func(t *testing.T) {
			request := httptest.NewRequest("GET", "/api/sudoku/batch?difficulty="+difficulty+"&count=2", nil)
			request.RemoteAddr = "192.0.2.20:1234"
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			if response.Code != http.StatusOK {
				t.Fatalf("batch status=%d body=%s", response.Code, response.Body.String())
			}
			if response.Header().Get("Cache-Control") != "no-store" {
				t.Fatal("batch response is cacheable")
			}
			var payload batchAPIResponse
			if err := json.Unmarshal(response.Body.Bytes(), &payload); err != nil {
				t.Fatal(err)
			}
			if len(payload.Puzzles) != 2 {
				t.Fatalf("puzzles=%d, want 2", len(payload.Puzzles))
			}
			seen := make(map[string]bool)
			for _, puzzle := range payload.Puzzles {
				board, err := sudoku.ParseBoard(puzzle.Puzzle)
				if err != nil || !board.Valid() {
					t.Fatalf("invalid puzzle %q: %v", puzzle.Puzzle, err)
				}
				solution, err := sudoku.ParseBoard(puzzle.Solution)
				if err != nil || !solution.Complete() || sudoku.SolutionCount(board, 2) != 1 {
					t.Fatalf("puzzle has invalid or non-unique solution: %v", err)
				}
				if puzzle.Difficulty != sudoku.Difficulty(difficulty) {
					t.Fatalf("difficulty=%s, want %s", puzzle.Difficulty, difficulty)
				}
				if seen[puzzle.Puzzle] {
					t.Fatalf("duplicate puzzle in batch: %s", puzzle.Puzzle)
				}
				seen[puzzle.Puzzle] = true
			}
		})
	}
}

func TestSudokuBatchAPIRejectsInvalidCountAndBusyGenerator(t *testing.T) {
	server, err := New()
	if err != nil {
		t.Fatal(err)
	}
	handler := server.Handler()
	for _, count := range []string{"0", "21", "1.5", "abc"} {
		request := httptest.NewRequest("GET", "/api/sudoku/batch?difficulty=easy&count="+count, nil)
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		if response.Code != http.StatusBadRequest {
			t.Errorf("count=%q status=%d, want 400", count, response.Code)
		}
	}
	for range cap(server.generation) {
		server.generation <- struct{}{}
	}
	request := httptest.NewRequest("GET", "/api/sudoku/batch?difficulty=easy&count=1", nil)
	request.RemoteAddr = "192.0.2.30:1234"
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusServiceUnavailable {
		t.Fatalf("busy status=%d, want 503", response.Code)
	}
	for range cap(server.generation) {
		<-server.generation
	}
	for range cap(server.batchLimit) {
		server.batchLimit <- struct{}{}
	}
	request = httptest.NewRequest("GET", "/api/sudoku/batch?difficulty=easy&count=1", nil)
	request.RemoteAddr = "192.0.2.30:1234"
	response = httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusServiceUnavailable {
		t.Fatalf("batch busy status=%d, want 503", response.Code)
	}
}

func TestSudokuBatchAPIHonorsCancelledRequest(t *testing.T) {
	server, err := New()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	request := httptest.NewRequest("GET", "/api/sudoku/batch?difficulty=easy&count=2", nil).WithContext(ctx)
	request.RemoteAddr = "192.0.2.40:1234"
	response := httptest.NewRecorder()
	server.Handler().ServeHTTP(response, request)
	if response.Body.Len() != 0 {
		t.Fatalf("cancelled request wrote response body %q", response.Body.String())
	}
}

func TestLocaleNegotiationAndLocalizedTemplates(t *testing.T) {
	server, err := New()
	if err != nil {
		t.Fatal(err)
	}
	handler := server.Handler()

	request := httptest.NewRequest("GET", "/", nil)
	request.Header.Set("Accept-Language", "fr-CA, en-US;q=0.8")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Header().Get("Content-Language") != "en" || !strings.Contains(response.Body.String(), "A calm, self-hosted Sudoku game.") {
		t.Fatalf("English page was not rendered: language=%q", response.Header().Get("Content-Language"))
	}
	if !strings.Contains(response.Body.String(), `rel="apple-touch-icon"`) ||
		!strings.Contains(response.Body.String(), `href="/static/icons/apple-touch-icon.png?v=2"`) {
		t.Fatal("HTML head is missing the versioned Apple touch icon")
	}

	request = httptest.NewRequest("GET", "/views/game", nil)
	request.Header.Set("X-Language", "de")
	request.Header.Set("HX-Request", "true")
	response = httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Header().Get("Content-Language") != "de" || !strings.Contains(response.Body.String(), "Schwierigkeit") {
		t.Fatalf("German HTMX fragment was not rendered: language=%q", response.Header().Get("Content-Language"))
	}

	for _, route := range []struct {
		path string
		view string
	}{{"/", "game"}, {"/stats", "stats"}, {"/settings", "settings"}, {"/views/stats", "stats"}} {
		request = httptest.NewRequest("GET", route.path, nil)
		response = httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		if response.Code != http.StatusOK || !strings.Contains(response.Body.String(), `id="view-template-game"`) ||
			!strings.Contains(response.Body.String(), `data-view="`+route.view+`"`) {
			t.Errorf("GET %s did not return the local app shell for %s: status=%d", route.path, route.view, response.Code)
		}
		if strings.Contains(response.Body.String(), "hx-get=") {
			t.Errorf("GET %s still has request-based navigation", route.path)
		}
	}
}

func TestLocaleAndManifestEndpoints(t *testing.T) {
	server, err := New()
	if err != nil {
		t.Fatal(err)
	}
	handler := server.Handler()

	request := httptest.NewRequest("GET", "/locales/en.json", nil)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusOK || !strings.Contains(response.Body.String(), `"title": "Statistics"`) {
		t.Fatalf("English locale response was invalid: status=%d", response.Code)
	}

	request = httptest.NewRequest("GET", "/manifest.webmanifest?lang=en", nil)
	response = httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusOK || !strings.Contains(response.Body.String(), "A calm, self-hosted Sudoku game.") {
		t.Fatalf("English manifest response was invalid: status=%d", response.Code)
	}
	var manifest struct {
		Icons []struct {
			Src   string `json:"src"`
			Sizes string `json:"sizes"`
			Type  string `json:"type"`
		} `json:"icons"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &manifest); err != nil {
		t.Fatal(err)
	}
	for _, want := range []struct {
		src   string
		sizes string
	}{
		{"/static/icons/icon-192.png?v=2", "192x192"},
		{"/static/icons/icon-512.png?v=2", "512x512"},
	} {
		found := false
		for _, icon := range manifest.Icons {
			if icon.Src == want.src && icon.Sizes == want.sizes && icon.Type == "image/png" {
				found = true
				break
			}
		}
		if !found {
			t.Errorf("manifest is missing PNG icon %s with size %s and type image/png", want.src, want.sizes)
		}
	}
}

func TestPNGIconsAreServed(t *testing.T) {
	server, err := New()
	if err != nil {
		t.Fatal(err)
	}
	handler := server.Handler()
	for _, tc := range []struct {
		path string
		want int
	}{
		{"/static/icons/apple-touch-icon.png?v=2", 180},
		{"/static/icons/icon-192.png?v=2", 192},
		{"/static/icons/icon-512.png?v=2", 512},
	} {
		request := httptest.NewRequest(http.MethodGet, tc.path, nil)
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		if response.Code != http.StatusOK {
			t.Errorf("GET %s: status=%d", tc.path, response.Code)
			continue
		}
		if got := response.Header().Get("Content-Type"); got != "image/png" {
			t.Errorf("GET %s: content type=%q, want image/png", tc.path, got)
		}
		image, err := png.DecodeConfig(response.Body)
		if err != nil {
			t.Errorf("GET %s: invalid PNG: %v", tc.path, err)
			continue
		}
		if image.Width != tc.want || image.Height != tc.want {
			t.Errorf("GET %s: dimensions=%dx%d, want %dx%d", tc.path, image.Width, image.Height, tc.want, tc.want)
		}
	}
}

func TestDefaultLanguageForInitialHTMLAndManifest(t *testing.T) {
	server, err := New()
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	handler := server.Handler()

	for _, tc := range []struct {
		accept, want, label string
	}{
		{"", "en", "Difficulty"},
		{"fr-FR, es-ES;q=0.8", "en", "Difficulty"},
		{"fr-FR, en-GB;q=0.8", "en", "Difficulty"},
		{"fr-FR, de-DE;q=0.8", "de", "Schwierigkeit"},
		{"de-AT", "de", "Schwierigkeit"},
		{"de-CH", "de", "Schwierigkeit"},
	} {
		for _, path := range []string{"/", "/manifest.webmanifest"} {
			request := httptest.NewRequest("GET", path, nil)
			request.Header.Set("Accept-Language", tc.accept)
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			if got := response.Header().Get("Content-Language"); got != tc.want {
				t.Errorf("%s with %q returned Content-Language %q, want %q", path, tc.accept, got, tc.want)
			}
			body := response.Body.String()
			if path == "/" && (!strings.Contains(body, `<html lang="`+tc.want+`">`) ||
				!strings.Contains(body, tc.label) || !strings.Contains(body, `/manifest.webmanifest?lang=`+tc.want)) {
				t.Errorf("initial HTML with %q did not render in %s", tc.accept, tc.want)
			}
			if path == "/manifest.webmanifest" && !strings.Contains(body, `"lang":"`+tc.want+`"`) {
				t.Errorf("manifest with %q did not render in %s", tc.accept, tc.want)
			}
		}
	}
}

func TestLocaleFallbackInRenderedPage(t *testing.T) {
	server, err := New()
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()

	app := server.localeTree["de"]["app"].(map[string]any)
	delete(app, "description")
	applyLocaleFallback(server.localeTree["de"], server.localeTree[defaultLanguage])

	request := httptest.NewRequest("GET", "/", nil)
	request.Header.Set("Accept-Language", "de")
	response := httptest.NewRecorder()
	server.Handler().ServeHTTP(response, request)
	body := response.Body.String()
	if !strings.Contains(body, "A calm, self-hosted Sudoku game.") || !strings.Contains(body, "Schwierigkeit") {
		t.Fatal("German page did not preserve German text and fill the missing description in English")
	}
}
