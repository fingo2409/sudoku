package web

import "embed"

// Files contains the browser resources served by the application.
//
//go:embed static locales/*.json
var Files embed.FS
