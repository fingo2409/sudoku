# Sudoku

<img src="src/web/static/icons/icon.svg" width="96" height="96" alt="Sudoku logo">

Sudoku is a lightweight, self-hosted progressive web app for classic 9×9 Sudoku. Play as a guest or create an account to continue a game on another device.

## Features

- Four difficulty levels: Easy, Medium, Hard, and Expert.
- Keyboard and touch controls, candidate notes, and optional automatic cleanup of conflicting notes.
- Saved games, a timer that pauses in the background, and statistics including wins, losses, and best times.
- Optional accounts for synchronizing games and statistics across devices.
- Installable PWA for mobile and desktop. After the first online visit, download puzzles for offline play and replenish the supply when back online.
- English and German interfaces with light, dark, and system themes. The app uses your saved language or the first supported browser language and defaults to English.

## Quick start

Compose uses the Sudoku release image. Copy the sample environment file if you want to customize the bind address, host port, or database path.

```sh
cp .env.example .env
docker compose pull
docker compose up -d
```

Open <http://localhost:8080>. Set `SUDOKU_PORT` to change the host port. Use HTTPS for accounts and PWA features when accessing Sudoku from another device. Compose keeps the SQLite database in a named volume.

Images are published to `ghcr.io/fingo2409/sudoku` for Linux AMD64 and ARM64. The default uses the `0.3.1` release tag. The `main` tag follows the main branch, and `latest` follows stable releases. See the [local build instructions](src/README.md#docker-build) if the package is unavailable or you want to build from source.

## Resource requirements

The operator-provided Kubernetes configuration requests 10m CPU and 16Mi memory, with limits of 200m CPU and 128Mi memory. A configuration with more headroom is 500m CPU and 256Mi memory. These are deployment settings. Refer to the [deployment notes](src/README.md#deployment) for optional Docker settings and workload considerations.

## Documentation and license

See the [technical documentation](src/README.md) for development, configuration, deployment, and synchronization details. Sudoku is released under the [MIT License](LICENSE).
