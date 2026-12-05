# Sudoku

<img src="src/web/static/icons/icon.svg" width="96" height="96" alt="Sudoku logo">

Sudoku is a lightweight, self-hosted progressive web app for classic 9×9 Sudoku. Play as a guest or create an account to continue a game on another device.

## Screenshots

|         | Light theme                                                                                           | Dark theme                                                                                          |
| ------- | ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Desktop | <img src="docs/screenshots/desktop-light.png" width="640" alt="Sudoku in the light theme on desktop"> | <img src="docs/screenshots/desktop-dark.png" width="640" alt="Sudoku in the dark theme on desktop"> |
| Mobile  | <img src="docs/screenshots/mobile-light.png" width="195" alt="Sudoku in the light theme on mobile">   | <img src="docs/screenshots/mobile-dark.png" width="195" alt="Sudoku in the dark theme on mobile">   |

## Features

- Four difficulty levels: Easy, Medium, Hard, and Expert.
- Keyboard and touch controls, candidate notes, and optional automatic cleanup of conflicting notes.
- Saved games, a timer that pauses in the background, and statistics including wins, losses, and best times.
- Optional accounts for synchronizing games and statistics across devices.
- Installable PWA for mobile and desktop. After the first online visit, download puzzles for offline play and replenish the supply when back online.
- English and German interfaces with light, dark, and system themes. The app uses your saved language or the first supported browser language and defaults to English.

## Quick start

From the repository root, start Sudoku with Docker Compose.

```sh
docker compose up -d
```

To customize the bind address, host port, or database path, copy `.env.example` to `.env` and edit the settings before starting.

Open <http://localhost:8080>. Set `SUDOKU_PORT` to change the host port. Use HTTPS for accounts and PWA features when accessing Sudoku from another device. Compose keeps the SQLite database in a named volume.

Optional imprint and privacy pages and search indexing controls are available in the [technical configuration guide](src/README.md#legal-pages-and-search-engine-directives).

Release images are available for Linux AMD64 and ARM64. Compose uses `ghcr.io/fingo2409/sudoku:latest` to follow stable releases. Run `docker compose pull` followed by `docker compose up -d` when updating. See the [local build instructions](src/README.md#docker-build) to build from source.

## Resource requirements

The operator-provided Kubernetes configuration requests 10m CPU and 16Mi memory, with limits of 200m CPU and 128Mi memory. A configuration with more headroom is 500m CPU and 256Mi memory. These are deployment settings. Refer to the [deployment notes](src/README.md#deployment) for optional Docker settings and workload considerations.

## Documentation and license

See the [technical documentation](src/README.md) for development, configuration, deployment, and synchronization details. See the [contributing guide](.github/CONTRIBUTING.md) to submit changes and the [security policy](.github/SECURITY.md) to report vulnerabilities. Sudoku is released under the [MIT License](LICENSE).
