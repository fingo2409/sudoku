package web

import (
	"bytes"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

var legalEnvKeys = []string{
	"IMPRINT_ENABLED", "PRIVACY_POLICY_ENABLED",
	"LEGAL_NAME", "LEGAL_STREET", "LEGAL_POSTAL_CODE", "LEGAL_CITY", "LEGAL_COUNTRY", "LEGAL_EMAIL",
	"SEO_NOINDEX", "SEO_NOFOLLOW", "SEO_NOARCHIVE", "SEO_NOSNIPPET", "SEO_LEGAL_NOINDEX",
}

func cleanLegalEnv(t *testing.T) {
	t.Helper()
	for _, key := range legalEnvKeys {
		t.Setenv(key, "")
		if err := os.Unsetenv(key); err != nil {
			t.Fatal(err)
		}
	}
}

func setOperator(t *testing.T) {
	t.Helper()
	t.Setenv("LEGAL_NAME", "Example Operator")
	t.Setenv("LEGAL_STREET", "Example Street")
	t.Setenv("LEGAL_POSTAL_CODE", "00000")
	t.Setenv("LEGAL_CITY", "Example City")
	t.Setenv("LEGAL_COUNTRY", "Example Country")
	t.Setenv("LEGAL_EMAIL", "operator@example.invalid")
}

func legalTestHandler(t *testing.T) http.Handler {
	t.Helper()
	server, err := New()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.Close() })
	return server.Handler()
}

func legalTestRequest(h http.Handler, path, language string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet, path, nil)
	r.Header.Set("Accept-Language", language)
	h.ServeHTTP(w, r)
	return w
}

func TestLegalRoutesAndFooter(t *testing.T) {
	for _, tc := range []struct {
		name             string
		imprint, privacy bool
	}{
		{name: "unset defaults"},
		{name: "imprint only", imprint: true},
		{name: "privacy only", privacy: true},
		{name: "both", imprint: true, privacy: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cleanLegalEnv(t)
			if tc.imprint || tc.privacy {
				setOperator(t)
			}
			if tc.imprint {
				t.Setenv("IMPRINT_ENABLED", "true")
			}
			if tc.privacy {
				t.Setenv("PRIVACY_POLICY_ENABLED", "true")
			}
			h := legalTestHandler(t)
			public := []string{"/", "/stats", "/settings", "/views/game", "/views/stats", "/views/settings"}
			for _, route := range []struct {
				path    string
				enabled bool
			}{{"/imprint", tc.imprint}, {"/privacy", tc.privacy}} {
				w := legalTestRequest(h, route.path, "en")
				want := http.StatusNotFound
				if route.enabled {
					want = http.StatusOK
					public = append(public, route.path)
				}
				if w.Code != want || w.Header().Get("Cache-Control") != "no-store" {
					t.Errorf("%s returned %d and cache control %q", route.path, w.Code, w.Header().Get("Cache-Control"))
				}
				if w.Header().Get("X-Robots-Tag") != "" || w.Header().Get("Set-Cookie") != "" {
					t.Errorf("%s unexpectedly declares robots rules or sets a cookie", route.path)
				}
			}
			for _, path := range public {
				w := legalTestRequest(h, path, "en")
				_, footer, found := strings.Cut(w.Body.String(), "<footer")
				if w.Code != http.StatusOK || !found {
					t.Fatalf("%s returned %d or is missing its footer", path, w.Code)
				}
				footer, _, _ = strings.Cut(footer, "</footer>")
				if strings.Contains(footer, `href="/imprint?lang=en"`) != tc.imprint ||
					strings.Contains(footer, `href="/privacy?lang=en"`) != tc.privacy {
					t.Errorf("%s has unexpected legal links", path)
				}
				if _, exists := w.Header()["X-Robots-Tag"]; exists {
					t.Errorf("%s has a robots header by default", path)
				}
				if w.Header().Get("Content-Security-Policy") == "" {
					t.Errorf("%s lost its content security policy", path)
				}
			}
		})
	}
}

func TestLegalTranslationsAndEscaping(t *testing.T) {
	cleanLegalEnv(t)
	setOperator(t)
	t.Setenv("IMPRINT_ENABLED", "true")
	t.Setenv("PRIVACY_POLICY_ENABLED", "true")
	t.Setenv("LEGAL_NAME", `<script>alert("name")</script> {email}`)
	t.Setenv("LEGAL_EMAIL", `"><img src=x onerror=alert(1)>@example.invalid`)
	h := legalTestHandler(t)
	for _, tc := range []struct {
		path, preferred, language, title, content string
	}{
		{"/imprint", "de-DE", "de", "Impressum", "Diese Sudoku-Instanz"},
		{"/imprint", "en", "en", "Imprint", "This Sudoku instance"},
		{"/privacy", "de", "de", "Datenschutzerklärung", "Kontolöschung und lokale Daten"},
		{"/privacy?lang=en", "de", "en", "Privacy policy", "Account deletion and local data"},
	} {
		w := legalTestRequest(h, tc.path, tc.preferred)
		body := w.Body.String()
		if w.Code != http.StatusOK || w.Header().Get("Content-Language") != tc.language {
			t.Fatalf("%s (%s) returned %d in %q", tc.path, tc.preferred, w.Code, w.Header().Get("Content-Language"))
		}
		for _, want := range []string{
			"<h1>" + tc.title + "</h1>", tc.content, "Example Street", "00000 Example City", "Example Country",
			`&lt;script&gt;alert(&#34;name&#34;)&lt;/script&gt; {email}`,
			`&#34;&gt;&lt;img src=x onerror=alert(1)&gt;@example.invalid`,
		} {
			if !strings.Contains(body, want) {
				t.Errorf("%s (%s) missing %q", tc.path, tc.preferred, want)
			}
		}
		if strings.Contains(body, "<script>alert") || strings.Contains(body, "<img src=x") {
			t.Error("operator information produced executable HTML")
		}
	}
}

func TestRobotsDirectives(t *testing.T) {
	for _, tc := range []struct {
		name          string
		flags         []string
		global, legal string
	}{
		{"noindex", []string{"SEO_NOINDEX"}, "noindex", "noindex"},
		{"nofollow", []string{"SEO_NOFOLLOW"}, "nofollow", "nofollow"},
		{"noarchive", []string{"SEO_NOARCHIVE"}, "noarchive", "noarchive"},
		{"nosnippet", []string{"SEO_NOSNIPPET"}, "nosnippet", "nosnippet"},
		{"legal only", []string{"SEO_LEGAL_NOINDEX"}, "", "noindex"},
		{"legal with global", []string{"SEO_LEGAL_NOINDEX", "SEO_NOFOLLOW"}, "nofollow", "noindex, nofollow"},
		{"all", []string{"SEO_NOINDEX", "SEO_NOFOLLOW", "SEO_NOARCHIVE", "SEO_NOSNIPPET", "SEO_LEGAL_NOINDEX"},
			"noindex, nofollow, noarchive, nosnippet", "noindex, nofollow, noarchive, nosnippet"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cleanLegalEnv(t)
			setOperator(t)
			t.Setenv("IMPRINT_ENABLED", "true")
			t.Setenv("PRIVACY_POLICY_ENABLED", "true")
			for _, flag := range tc.flags {
				t.Setenv(flag, "true")
			}
			h := legalTestHandler(t)
			for _, route := range []struct{ path, want string }{
				{"/", tc.global}, {"/stats", tc.global}, {"/settings", tc.global},
				{"/views/settings", tc.global}, {"/views/game", tc.global},
				{"/imprint", tc.legal}, {"/privacy", tc.legal},
				{"/api/sudoku?difficulty=invalid", ""}, {"/api/auth/session", ""},
				{"/static/sw.js", ""}, {"/locales/en.json", ""}, {"/healthz", ""},
				{"/manifest.webmanifest", ""}, {"/not-a-page", ""},
			} {
				w := legalTestRequest(h, route.path, "en")
				values := w.Header().Values("X-Robots-Tag")
				if len(values) > 1 || (len(values) != 0 && route.want == "") || w.Header().Get("X-Robots-Tag") != route.want {
					t.Errorf("%s has robots header %q, want %q", route.path, values, route.want)
				}
			}
		})
	}
}

func TestMissingLegalInformation(t *testing.T) {
	cleanLegalEnv(t)
	var logs bytes.Buffer
	previous := log.Writer()
	log.SetOutput(&logs)
	t.Cleanup(func() { log.SetOutput(previous) })

	legalTestHandler(t)
	if logs.Len() != 0 {
		t.Fatalf("disabled pages caused a warning: %s", logs.String())
	}

	t.Setenv("PRIVACY_POLICY_ENABLED", "true")
	t.Setenv("LEGAL_NAME", "Example Operator")
	t.Setenv("LEGAL_CITY", "   ")
	h := legalTestHandler(t)
	if !strings.Contains(logs.String(), "warning: legal pages enabled with missing operator information") {
		t.Fatalf("missing startup warning: %s", logs.String())
	}
	for _, key := range []string{"LEGAL_STREET", "LEGAL_POSTAL_CODE", "LEGAL_CITY", "LEGAL_COUNTRY", "LEGAL_EMAIL"} {
		if !strings.Contains(logs.String(), key) {
			t.Errorf("startup warning omitted %s", key)
		}
	}
	if strings.Contains(logs.String(), "Example Operator") || strings.Contains(logs.String(), "LEGAL_NAME") {
		t.Error("startup warning included supplied information")
	}
	if w := legalTestRequest(h, "/privacy", "en"); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "Example Operator") {
		t.Error("privacy page with incomplete information was not rendered")
	}
}
