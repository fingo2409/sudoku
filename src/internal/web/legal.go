package web

import (
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
)

type legalConfig struct {
	ImprintEnabled bool
	PrivacyEnabled bool
	contact        *strings.Replacer
}

type robotsConfig struct {
	global string
	legal  string
}

func envFlag(key string) bool {
	enabled, _ := strconv.ParseBool(strings.TrimSpace(os.Getenv(key)))
	return enabled
}

func loadLegalConfig() legalConfig {
	config := legalConfig{
		ImprintEnabled: envFlag("IMPRINT_ENABLED"),
		PrivacyEnabled: envFlag("PRIVACY_POLICY_ENABLED"),
	}
	if !config.ImprintEnabled && !config.PrivacyEnabled {
		return config
	}
	var missing []string
	var replacements []string
	for _, field := range []struct{ key, placeholder string }{
		{"LEGAL_NAME", "{name}"},
		{"LEGAL_STREET", "{street}"},
		{"LEGAL_POSTAL_CODE", "{postalCode}"},
		{"LEGAL_CITY", "{city}"},
		{"LEGAL_COUNTRY", "{country}"},
		{"LEGAL_EMAIL", "{email}"},
	} {
		value := strings.TrimSpace(os.Getenv(field.key))
		if value == "" {
			missing = append(missing, field.key)
		}
		replacements = append(replacements, field.placeholder, value)
	}
	config.contact = strings.NewReplacer(replacements...)
	if len(missing) > 0 {
		log.Printf("warning: legal pages enabled with missing operator information (%s)", strings.Join(missing, ", "))
	}
	return config
}

func loadRobotsConfig() robotsConfig {
	var directives []string
	noindex := envFlag("SEO_NOINDEX")
	if noindex {
		directives = append(directives, "noindex")
	}
	for _, rule := range []struct{ key, name string }{
		{"SEO_NOFOLLOW", "nofollow"},
		{"SEO_NOARCHIVE", "noarchive"},
		{"SEO_NOSNIPPET", "nosnippet"},
	} {
		if envFlag(rule.key) {
			directives = append(directives, rule.name)
		}
	}
	global := strings.Join(directives, ", ")
	legal := global
	if !noindex && envFlag("SEO_LEGAL_NOINDEX") {
		legal = strings.Join(append([]string{"noindex"}, directives...), ", ")
	}
	return robotsConfig{global: global, legal: legal}
}

func setRobotsHeader(w http.ResponseWriter, directives string) {
	if directives != "" {
		w.Header().Set("X-Robots-Tag", directives)
	}
}

func (s *Server) legalPage(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	view := strings.TrimPrefix(r.URL.Path, "/")
	enabled := s.legal.ImprintEnabled
	if view == "privacy" {
		enabled = s.legal.PrivacyEnabled
	}
	if !enabled {
		http.NotFound(w, r)
		return
	}

	language, ok := supportedLanguage(r.URL.Query().Get("lang"))
	if !ok {
		language = s.requestLanguage(r)
	}
	messages := s.locales[language]
	data := legalPageData{
		pageData: pageData{
			Language: language,
			Texts:    s.localeTree[language],
			Legal:    s.legal,
		},
		Title: messages["legal."+view+".title"],
		Intro: messages["legal."+view+".intro"],
	}
	for _, key := range []string{"name", "street", "locality", "country", "email"} {
		line := strings.TrimSpace(s.legal.contact.Replace(messages["legal.contact."+key]))
		if line != "" {
			data.Contact = append(data.Contact, line)
		}
	}
	if view == "privacy" {
		for _, key := range []string{"accounts", "cookies", "sync", "browser", "server", "deletion"} {
			prefix := "legal.privacy." + key + "."
			data.Sections = append(data.Sections, legalSection{messages[prefix+"heading"], messages[prefix+"text"]})
		}
	}

	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Content-Language", language)
	w.Header().Add("Vary", "Accept-Language, X-Language")
	setRobotsHeader(w, s.robots.legal)
	if err := s.templates.ExecuteTemplate(w, "legal.html", data); err != nil {
		http.Error(w, "template error", http.StatusInternalServerError)
	}
}

type legalPageData struct {
	pageData
	Title    string
	Intro    string
	Contact  []string
	Sections []legalSection
}

type legalSection struct {
	Heading string
	Text    string
}
