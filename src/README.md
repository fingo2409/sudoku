# Sudoku technical documentation

## Architecture

Sudoku is a single Go HTTP server. It uses `net/http`, `html/template`, locally bundled HTMX, vanilla JavaScript, and SQLite through the pure Go `modernc.org/sqlite` driver. Templates, locales, CSS, JavaScript, and PWA assets are embedded in the binary.

| Path                                                                     | Purpose                                                           |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| [cmd/sudoku](cmd/sudoku)                                                 | HTTP listener, lifecycle, and container healthcheck               |
| [internal/web](internal/web)                                             | Routes, templates, puzzle API, localization, and security headers |
| [internal/sudoku](internal/sudoku)                                       | Board, generation, solver, and difficulty classification          |
| [internal/accounts](internal/accounts)                                   | Authentication, SQLite migrations, and synchronization API        |
| [web](web)                                                               | Embedded translations, JavaScript, HTMX, CSS, and icons           |
| [scripts](scripts)                                                       | Formatting check                                                  |
| [Dockerfile](../Dockerfile) and [Compose configuration](../compose.yaml) | Build and deployment                                              |
| [Workflows](../.github/workflows)                                        | CI checks and GHCR publication                                    |

## Local development

Use Go 1.26 or newer and Node.js 24 LTS for the same frontend environment as CI. From the repository root:

```sh
HTTP_ADDR=127.0.0.1 go -C src run -buildvcs=false ./cmd/sudoku
```

Open <http://localhost:8080>. Rebuild or restart the process after editing embedded assets. To build a local executable:

```sh
CGO_ENABLED=0 go -C src build -buildvcs=false -trimpath -o sudoku ./cmd/sudoku
```

The example writes `src/sudoku`. Relative database paths resolve from the running process's working directory.

## Configuration

| Variable           | Default                                                                  | Scope                                                                                     |
| ------------------ | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `HTTP_ADDR`        | `0.0.0.0`                                                                | HTTP listener address. Set it to `127.0.0.1` for direct local development.                |
| `HTTP_PORT`        | `8080`                                                                   | HTTP listener port. Keep 8080 with the supplied Compose port mapping.                     |
| `SUDOKU_DB_PATH`   | `./data/sudoku.sqlite3` on the host, `/data/sudoku.sqlite3` in the image | SQLite file path. Compose allows overriding it within the persistent volume.              |
| `SUDOKU_BIND_ADDR` | `127.0.0.1`                                                              | Compose host bind address. Use a reachable address only when the deployment calls for it. |
| `SUDOKU_PORT`      | `8080`                                                                   | Compose host port.                                                                        |

### Legal pages and search engine directives

For a standalone process, export these variables in its environment. With Docker Compose, set them in the optional `.env` file next to `compose.yaml`. Recreate the Compose container with `docker compose up -d` or restart the standalone process with the updated environment. Use `true` and `false` for boolean flags.

| Variable | Default | Effect |
| --- | --- | --- |
| `IMPRINT_ENABLED` | `false` | Publishes `/imprint` and shows its footer link. |
| `PRIVACY_POLICY_ENABLED` | `false` | Publishes `/privacy` and shows its footer link. |
| `LEGAL_NAME` | Empty | Operator's name or organization. |
| `LEGAL_STREET` | Empty | Street address. |
| `LEGAL_POSTAL_CODE` | Empty | Postal code. |
| `LEGAL_CITY` | Empty | City or locality. |
| `LEGAL_COUNTRY` | Empty | Country. |
| `LEGAL_EMAIL` | Empty | Public contact email address. |
| `SEO_NOINDEX` | `false` | Sends `noindex` to request exclusion from search results. |
| `SEO_NOFOLLOW` | `false` | Sends `nofollow` to ask crawlers to avoid following links from the page. |
| `SEO_NOARCHIVE` | `false` | Sends `noarchive` to request suppression of cached copies in supporting search engines. |
| `SEO_NOSNIPPET` | `false` | Sends `nosnippet` to request suppression of search-result snippets. |
| `SEO_LEGAL_NOINDEX` | `false` | Adds `noindex` on enabled legal pages only. |

Either legal page can be enabled independently. Both are public when enabled and return HTTP 404 when disabled. Both use the same contact fields. If either page is enabled, startup warns about missing fields and continues. The warning lists variable names only. Legal pages are fetched online and served with `Cache-Control: no-store`.

Example with both pages enabled and only the legal pages excluded from indexing. Replace these fictional values before serving the pages.

```dotenv
IMPRINT_ENABLED=true
PRIVACY_POLICY_ENABLED=true
LEGAL_NAME="Example Organization"
LEGAL_STREET="Example Street 1"
LEGAL_POSTAL_CODE=00000
LEGAL_CITY="Example City"
LEGAL_COUNTRY="Example Country"
LEGAL_EMAIL=operator@example.invalid
SEO_LEGAL_NOINDEX=true
```

Example for an instance whose public HTML pages should be excluded from indexing and should request that crawlers avoid following links.

```dotenv
SEO_NOINDEX=true
SEO_NOFOLLOW=true
```

Global directives apply to public HTML responses, including the legal pages and HTML view endpoints. They are combined into a single `X-Robots-Tag` header, such as `noindex, nofollow`. With all flags off, the application omits the header. Search engines that support `noindex` can remove an already indexed page after crawling it again and reading the header. Support for `noarchive` varies and Google Search ignores it. These directives provide no access protection. [Google Search Central robots directives](https://developers.google.com/search/docs/crawling-indexing/robots-meta-tag)

Edit the `legal` section in both [English](web/locales/en.json) and [German](web/locales/de.json) locales to customize the content, then rebuild and redeploy because the locale files are embedded. The shared contact lines under `legal.contact` accept `{name}`, `{street}`, `{postalCode}`, `{city}`, `{country}`, and `{email}`. Keep the section keys and edit their text. The application renders the text and contact values as escaped HTML text.

### Privacy information for your instance

Sudoku is self-hosted. The bundled privacy text describes the application and leaves infrastructure details to the operator. Before enabling `/privacy`, complete both locales for your actual deployment.

- Set the controller's name, address and email using the existing `LEGAL_*` settings. In `legal.privacy.intro`, add the contact details of the data protection officer and the controller's representative where applicable. Review any separately required imprint information.
- In `legal.privacy.server.text`, identify the actual recipients or categories of recipients, including any hosting, reverse proxy, logging or backup providers that receive personal data. Describe any additional processing, the data involved, its purposes, the applicable legal bases and the legitimate interests relied on under Article 6(1)(f) GDPR.
- In `legal.privacy.server.text` or `legal.privacy.deletion.text`, state the actual retention periods or criteria for application and infrastructure logs, backups and any other operator-held copies. Review the content collected by your deployment and its log rotation, backup expiry and handling of deletions after a restore. Account deletion applies to the active SQLite database.
- In `legal.privacy.server.text`, state whether your deployment transfers personal data to third countries or international organisations. Where applicable, describe the destination, the adequacy decision or other transfer basis, the applicable safeguards and how users can obtain a copy or find them. Disclose any automated decision-making covered by Article 22 GDPR that your deployment adds, including its logic, significance and expected consequences.
- Confirm the legal bases in both locales for your instance, including whether the chosen account features fall under Article 6(1)(b) GDPR, and assess the legitimate interests and their balance for Article 6(1)(f). Check strict necessity under section 25(2)(2) TDDDG for each cookie and browser storage use, including its lifetime, where German law applies. If you rely on consent for any processing, explain how to withdraw it and that withdrawal leaves earlier lawful processing unaffected.
- In `legal.privacy.deletion.text`, verify the rights and complaint information and add the relevant supervisory authority's contact details for your instance. If you plan to use collected data for a new purpose, provide information about that purpose and the applicable Article 13 details before processing it for that purpose.

## Database and persistence

SQLite stores accounts, session hashes, synced games, active game leases, and imports. The connection uses WAL, foreign keys, a busy timeout, and a single open connection. Startup applies transactional schema migrations in [store.go](internal/accounts/store.go), tracked by `PRAGMA user_version` and `schema_migrations`. Version 1 creates the account and sync schema. Version 2 adds session cookie expiry tracking. Back up the database before upgrades. An older binary can reject a newer schema.

Use one writable application replica per database. Compose stores the database and SQLite sidecars in the `sudoku-data` volume. Keep the Compose project name and volume when updating. For a live backup, use the SQLite backup API, for example `sqlite3 /path/to/sudoku.sqlite3 ".backup '/path/to/backup.sqlite3'"` from a host with access to the files. For an offline copy, stop the app before copying the database and any remaining WAL and SHM sidecars. Restore into a stopped deployment and ensure the runtime user can write both the database and its directory. Protect database backups as account data.

## Authentication and security

Accounts are optional. Usernames are ASCII, case-insensitive, and 3–32 characters long. Passwords are 10–128 bytes and hashed with salted Argon2id. Registration and login are rate limited using the direct peer address. One password hash or verification runs at a time because a new hash uses 64 MiB of Argon2id working memory. Requests arriving while that slot is occupied receive HTTP 429 and may retry.

Sessions use random 256-bit tokens stored as SHA-256 hashes in SQLite. They expire 365 days after issue or the last renewal. Authenticated requests can renew the session and cookie at most weekly. Expired session rows are purged when a new session is created. The session cookie uses `Secure`, `HttpOnly`, and `SameSite=Lax`. Mutations require the matching CSRF cookie and request header, and the request origin host is checked when supplied. The CSRF cookie uses `Secure` and `SameSite=Strict`. The app uses parameterized SQL for user inputs, Go's contextual HTML escaping, and a same-origin CSP without inline script or style allowances. Account API responses use `Cache-Control: no-store`.

Terminate TLS at a trusted reverse proxy and preserve the external Host header. Plain HTTP on a LAN address can break secure cookies and service worker registration. The app does its own limiting by socket peer, so multiple users behind a reverse proxy can share a limit. Keep client-aware limits at the proxy if needed. The TLS endpoint can send HSTS for an HTTPS-only deployment. See the [security policy](../.github/SECURITY.md) for disclosure.

## Puzzle generation and gameplay

The server generates a complete board, removes clues while retaining one solution, and classifies puzzles using singles, naked pairs, and box-line interactions. Puzzles that require more than these strategies are classified as Expert. The generator attempts to match the requested difficulty and can return a uniquely solvable fallback labeled with its detected difficulty. The batch API supplies the requested difficulty for offline storage and caps batches at 20. Both routes limit generation concurrency and request rates.

The client handles moves immediately using the local solution. An incorrect entry adds one mistake and the third ends the game. With automatic cleanup enabled, a correct placement removes that digit from candidate notes in the same row, column, and box. The timer measures active time with `performance.now()`, checkpoints elapsed milliseconds, and pauses when the page is hidden. Server time manages sessions, leases, and update timestamps.

## Game state synchronization

The browser stores game state, statistics, preferences, and sync bookkeeping in `localStorage`. Guest games and statistics stay local. For an authenticated player, state updates save locally first and can be synchronized to the server once authenticated and online. Losing connectivity or the session leaves local play available. The server validates puzzle state and game metadata. The browser has the solution to support immediate offline validation.

On first sign-in, players can explicitly import existing local games and statistics. The client sends up to 100 games per idempotent batch and marks the import complete after confirming every batch. Imports retain existing server games and deduplicate by game ID. Older aggregate statistics without identifiable games use the greatest imported value per metric when overlap is unknown. The server serializes import requests, and browser Web Locks coordinate multi-tab work where available.

An active game has a two-minute device lease. A player can transfer it to another device. Server updates compare the expected version atomically. When offline or concurrent edits conflict, the UI preserves the local state and lets the player choose which version to continue. The discarded choice is retained locally as a backup. Sync uses the browser's accumulated active time instead of calculating time from the server clock.

## Footer layout

The mobile `#page` rule previously set `flex: 1 1 0` and `min-height: 0` for every view. This let the main flex item become shorter than its contents. Statistics and settings could paint beyond the main item into the footer's space, even though the footer already followed it in the document flow.

The main item now grows from its content height, and the footer keeps its own height. Short pages fill the shell's `100dvh` minimum height with a `100vh` fallback. Long pages expand the shell and scroll the footer with the document. The shell's safe-area padding keeps the links above the iOS home indicator. The compact game grid still sizes the board within the available space on narrow screens. When both legal flags are disabled, the footer takes up no space.

The existing service-worker fingerprint covers the changed stylesheet, so an updated worker precaches the corrected layout for offline use.

## Offline architecture

The service worker registers with scope `/` and precaches the app shell, styles, scripts, locale files, manifests, and icons. The app shell includes the views needed for client-side navigation. Navigation and static resources use network-first fetching with cache fallback. The server injects a fingerprint of embedded web files and templates into the worker's cache identifier. The updated worker activates after precaching and controlled tabs save the game before refreshing. Cache cleanup leaves IndexedDB intact. The worker bypasses API requests, including account and synchronization endpoints.

New games prefer the server when online and fall back to locally stocked puzzles when needed. The inventory is separate from the current game and statistics. It uses IndexedDB database `sudoku.offline`, schema version 1, with `puzzles`, `history`, and `metadata` stores. It deduplicates puzzles by the 81-cell clue layout, remembers up to 500 used puzzles, and reserves puzzles transactionally. A local marker connects a reservation to the saved game so the next visit can recover from an interrupted start.

The target is 20 puzzles per difficulty. At 10 or fewer available puzzles, the browser attempts to replenish missing puzzles in batches of up to five, with at most two parallel requests. Opening or returning to the app and coming back online can trigger replenishment. Browser storage eviction, network failures, and server limits can reduce the available stock. If a difficulty runs out while offline, the current game is preserved and the UI offers available alternatives. The first successful online load prepares the shell and begins filling the inventory. Browser policies, notably on mobile, can suspend background work or evict site data. Open the app again online to rebuild the stock.

## Testing

From the repository root:

```sh
npm --prefix src ci
npm --prefix src run format:check
npm --prefix src test
go -C src vet ./...
go -C src test ./...
go -C src test -race ./...
go -C src build -buildvcs=false ./...
```

The formatting script checks Go files with `gofmt` and HTML, CSS, JavaScript, JSON, and the public README with Prettier. Go tests cover generation, request limits, authentication, migrations, and synchronization. Node tests cover gameplay, storage, timer and navigation events, accounts, offline inventory, and worker fallbacks using simulated browser APIs. The race detector needs a supported host with CGO and a C compiler. Production images use a pure Go build.

The optional [browser sync suite](scripts/test-sync-browser.cjs) uses Playwright with Chromium and WebKit. Run it against a loopback server backed by a disposable SQLite database because it creates test accounts. Set `BASE` to the server URL. Use HTTPS for WebKit session cookies. Set `PLAYWRIGHT_MODULE` to an installed Playwright module if it is outside this project. The browser suite has no production dependency.

```sh
BASE=https://localhost:39186 node src/scripts/test-sync-browser.cjs
```

## Docker build

Run these commands from the repository root. Keep `compose.yaml` first so Compose resolves the build context and project directory from the root. The [build overlay](../deploy/compose.build.yaml) selects `sudoku:local` and can be combined with the limits overlay by adding `-f deploy/compose.limits.yaml` before `up`.

```sh
docker compose -f compose.yaml -f deploy/compose.build.yaml up -d --build
# Or build the image directly.
docker build -t sudoku:local .
```

BuildKit compiles on the builder platform for `TARGETOS` and `TARGETARCH`. The final `scratch` image contains the static executable, an owned data directory, and license notices. It runs as UID/GID 65532 and uses the executable itself to probe `/healthz`. Use `/readyz` to check SQLite availability. For bind mounts, grant UID/GID 65532 write access to the host directory before starting. Docker initializes new named volumes with the image directory ownership.

## CI and image publishing

| Event | Checks | Container result |
| --- | --- | --- |
| Push to `main` | Go tests, race detector, vet, build, frontend tests, and formatting | CI only |
| Pull request | Same CI checks and Compose configuration validation | Linux AMD64 and ARM64 test build with read-only permissions |
| Push of a `v*` tag | Version validation followed by the same CI checks | Linux AMD64 and ARM64 images published to GHCR after CI succeeds |
| Manual run on a `v*` tag | Same validation and CI checks as a tag push | Release image published for both platforms |

The [CI workflow](../.github/workflows/ci.yml) runs for documentation changes too. This keeps the named checks available to branch protection. The [publishing workflow](../.github/workflows/docker.yml) accepts only version tags in `fingo2409/sudoku`, including for manual runs. Actions are pinned to commit SHAs. Published images include OCI labels, an SBOM, and build provenance. Builds reuse the GitHub Actions cache.

### Release process

1. Set [SUDOKU_VERSION](../SUDOKU_VERSION) to the intended SemVer version without build metadata. Update the changelog for the release.
2. After CI passes on the release commit, create and push a tag matching `v` plus `SUDOKU_VERSION`. The publishing workflow validates the version against the tagged commit before running CI and building the image.
3. Confirm the publishing run succeeded and the expected tags are available on GHCR. Publish stable versions in ascending order and wait for each publish to complete before pushing the next stable tag. A manual rerun on an older stable tag can move `latest` back to that version.

Images are published to `ghcr.io/fingo2409/sudoku`.

| Build | Image tags |
| --- | --- |
| Stable release, for example `v0.4.0` | `0.4.0` and `latest` |
| Prerelease, for example `v0.4.0-rc.1` | `0.4.0-rc.1` |

Compose uses `ghcr.io/fingo2409/sudoku:latest` by default to follow stable releases. Run `docker compose pull` and then `docker compose up -d` to apply an update.

## Deployment

Deploy a single replica with a persistent writable volume mounted at `/data`. On Kubernetes or K3s, use `/healthz` for liveness, `/readyz` for readiness, and a volume security context compatible with UID/GID 65532. On Docker, update by pulling the configured tag and running `docker compose up -d` again. Keep the named volume and avoid `docker compose down --volumes` unless intentionally deleting the database.

These are operator-provided resource settings. They describe a deployment configuration and do not establish independently verified minimums.

| Environment                         | CPU  | Memory  |
| ----------------------------------- | ---- | ------- |
| Kubernetes request                  | 10m  | 16Mi    |
| Kubernetes limit                    | 200m | 128Mi   |
| Kubernetes limit with headroom      | 500m | 256Mi   |
| Docker optional limit               | 0.2  | 128 MiB |
| Docker optional limit with headroom | 0.5  | 256 MiB |

Kubernetes requests reserve scheduling capacity. Docker CPU and memory settings here are runtime limits. The default Compose file leaves resources unrestricted. To apply the optional limits, use [deploy/compose.limits.yaml](../deploy/compose.limits.yaml):

```sh
docker compose -f compose.yaml -f deploy/compose.limits.yaml up -d
```

For more headroom, change the overlay to `cpus: 0.5` and `mem_limit: 256m`, and adjust `GOMEMLIMIT` if needed. Observe usage during sign-ins and puzzle generation before choosing limits. The optional Go memory setting is a soft runtime target. Container limits apply to all memory used by the process.

In a local AMD64 smoke test of the pre-publication 0.2.3 build without configured container limits, `docker stats --no-stream` showed 9.08 MiB at idle and 74.87 MiB immediately after four puzzle API requests and one account registration. CPU read 0.00% in both snapshots taken outside the active requests. These single observations do not measure peak use or sustained load.

## Troubleshooting

- If the service fails to open SQLite, check directory ownership, free storage, database path, and the volume mount. Use `docker compose logs sudoku` and query `/readyz`.
- For missing offline games, check HTTPS or localhost, service worker registration, IndexedDB availability, and the stock for the chosen difficulty. Reopen online and allow time for replenishment.
- For failed account changes, check the browser's secure cookies, external Host forwarding, network connectivity, and rate-limit responses.
- If the UI serves stale files, inspect service worker registration and network responses. Clearing all site data also deletes local games and stock.
- For Kubernetes restarts, examine pod events, the previous container logs, and the termination reason. An `OOMKilled` reason points to memory pressure. Probe failures appear in pod events.

## Third-party licenses

The image ships notices for linked Go modules, the Go toolchain's runtime and standard library, and [vendored HTMX 2.0.7](web/static/vendor/LICENSE.txt), which uses the BSD 2-Clause license. Review upstream HTMX releases manually when updating the vendored file and its license. The pinned Go runtime dependency set uses permissive MIT and BSD terms and includes SQLite's public-domain code. The modernc packages carry additional upstream notices in their module license files. Prettier is an MIT-licensed development dependency. The Sudoku icon files are shipped as project assets.
