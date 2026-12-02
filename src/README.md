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

## Database and persistence

SQLite stores accounts, session hashes, synced games, active game leases, and imports. The connection uses WAL, foreign keys, a busy timeout, and a single open connection. Startup applies transactional schema migrations in [store.go](internal/accounts/store.go), tracked by `PRAGMA user_version` and `schema_migrations`. Version 1 creates the account and sync schema. Version 2 adds session cookie expiry tracking. Back up the database before upgrades. An older binary can reject a newer schema.

Use one writable application replica per database. Compose stores the database and SQLite sidecars in the `sudoku-data` volume. Keep the Compose project name and volume when updating. For a live backup, use the SQLite backup API, for example `sqlite3 /path/to/sudoku.sqlite3 ".backup '/path/to/backup.sqlite3'"` from a host with access to the files. For an offline copy, stop the app before copying the database and any remaining WAL and SHM sidecars. Restore into a stopped deployment and ensure the runtime user can write both the database and its directory. Protect database backups as account data.

## Authentication and security

Accounts are optional. Usernames are ASCII, case-insensitive, and 3–32 characters long. Passwords are 10–128 bytes and hashed with salted Argon2id. Registration and login are rate limited using the direct peer address. One password hash or verification runs at a time because a new hash uses 64 MiB of Argon2id working memory. Requests arriving while that slot is occupied receive HTTP 429 and may retry.

Sessions use random 256-bit tokens stored as SHA-256 hashes in SQLite. They expire after 365 days of inactivity, with cookie renewal at most weekly. The session cookie uses `Secure`, `HttpOnly`, and `SameSite=Lax`. Mutations require the matching CSRF cookie and request header, and the request origin host is checked when supplied. The CSRF cookie uses `Secure` and `SameSite=Strict`. The app uses parameterized SQL for user inputs, Go's contextual HTML escaping, and a same-origin CSP without inline script or style allowances. Account API responses use `Cache-Control: no-store`.

Terminate TLS at a trusted reverse proxy and preserve the external Host header. Plain HTTP on a LAN address can break secure cookies and service worker registration. The app does its own limiting by socket peer, so multiple users behind a reverse proxy can share a limit. Keep client-aware limits at the proxy if needed. The TLS endpoint can send HSTS for an HTTPS-only deployment. See the [security policy](../SECURITY.md) for disclosure.

## Puzzle generation and gameplay

The server generates a complete board, removes clues while retaining one solution, and classifies puzzles using singles, naked pairs, and box-line interactions. Puzzles that require more than these strategies are classified as Expert. The generator attempts to match the requested difficulty and can return a uniquely solvable fallback labeled with its detected difficulty. The batch API supplies the requested difficulty for offline storage and caps batches at 20. Both routes limit generation concurrency and request rates.

The client handles moves immediately using the local solution. An incorrect entry adds one mistake and the third ends the game. With automatic cleanup enabled, a correct placement removes that digit from candidate notes in the same row, column, and box. The timer measures active time with `performance.now()`, checkpoints elapsed milliseconds, and pauses when the page is hidden. Server time manages sessions, leases, and update timestamps.

## Game state synchronization

The browser stores game state, statistics, preferences, and sync bookkeeping in `localStorage`. Guest games and statistics stay local. For an authenticated player, state updates save locally first and can be synchronized to the server once authenticated and online. Losing connectivity or the session leaves local play available. The server validates puzzle state and game metadata. The browser has the solution to support immediate offline validation.

On first sign-in, players can explicitly import existing local games and statistics. The client sends up to 100 games per idempotent batch and marks the import complete after confirming every batch. Imports retain existing server games and deduplicate by game ID. Older aggregate statistics without identifiable games use the greatest imported value per metric when overlap is unknown. The server serializes import requests, and browser Web Locks coordinate multi-tab work where available.

An active game has a two-minute device lease. A player can transfer it to another device. Server updates compare the expected version atomically. When offline or concurrent edits conflict, the UI preserves the local state and lets the player choose which version to continue. The discarded choice is retained locally as a backup. Sync uses the browser's accumulated active time instead of calculating time from the server clock.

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

## Docker build

```sh
docker compose -f compose.yaml -f compose.build.yaml up -d --build
# Or build the image directly.
docker build -t sudoku:local .
```

BuildKit compiles on the builder platform for `TARGETOS` and `TARGETARCH`. The final `scratch` image contains the static executable, an owned data directory, and license notices. It runs as UID/GID 65532 and uses the executable itself to probe `/healthz`. Use `/readyz` to check SQLite availability. For bind mounts, grant UID/GID 65532 write access to the host directory before starting. Docker initializes new named volumes with the image directory ownership.

The [Docker workflow](../.github/workflows/docker.yml) runs the same checks as CI for its exact ref before publishing both platforms. Publication runs in the upstream `fingo2409/sudoku` repository and uses its lowercase name and `GITHUB_TOKEN` to publish GHCR images, with OCI labels, SBOM, and build provenance. Main builds receive `main` and a commit SHA tag. A release ref must match `v` plus [SUDOKU_VERSION](../SUDOKU_VERSION). Stable releases also publish the major, major.minor, and `latest` tags. Publish stable version tags in ascending order and wait for each publish to complete before pushing the next stable tag. Pre-releases receive their full version and SHA tag. The workflows pin dependencies to commit SHAs and record the corresponding release versions next to the pins.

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

Kubernetes requests reserve scheduling capacity. Docker CPU and memory settings here are runtime limits. The default Compose file leaves resources unrestricted. To apply the optional limits, use [compose.limits.yaml](../compose.limits.yaml):

```sh
docker compose -f compose.yaml -f compose.limits.yaml up -d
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
