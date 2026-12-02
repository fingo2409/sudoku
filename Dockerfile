# syntax=docker/dockerfile:1
FROM --platform=${BUILDPLATFORM} golang:1.27-alpine AS build
WORKDIR /build
ENV GOTOOLCHAIN=local

COPY src/go.mod src/go.sum ./
RUN go mod download
COPY src/cmd ./cmd
COPY src/internal ./internal
COPY src/web ./web

ARG TARGETOS
ARG TARGETARCH
RUN CGO_ENABLED=0 GOOS="$TARGETOS" GOARCH="$TARGETARCH" \
      go build -buildvcs=false -trimpath -ldflags="-s -w" -o /out/sudoku ./cmd/sudoku \
    && mkdir -p /out/data

RUN mkdir -p /out/licenses/go /out/licenses/htmx \
    && cp "$(go env GOROOT)/LICENSE" "$(go env GOROOT)/PATENTS" /out/licenses/go/ \
    && cp web/static/vendor/LICENSE.txt /out/licenses/htmx/ \
    && CGO_ENABLED=0 GOOS="$TARGETOS" GOARCH="$TARGETARCH" go list -deps \
         -f '{{with .Module}}{{if not .Main}}{{.Path}} {{.Dir}}{{end}}{{end}}' ./cmd/sudoku \
         > /tmp/linked-modules \
    && sort -u /tmp/linked-modules | while read -r module directory; do \
         [ -n "$module" ] || continue; \
         destination="/out/licenses/go-modules/$module"; \
         mkdir -p "$destination"; \
         for notice in "$directory"/LICENSE* "$directory"/COPYING* "$directory"/NOTICE* "$directory"/PATENTS*; do \
           [ -f "$notice" ] || continue; \
           cp "$notice" "$destination/"; \
         done; \
         test -n "$(ls -A "$destination")" || exit 1; \
       done

FROM scratch

LABEL org.opencontainers.image.title="Sudoku" \
      org.opencontainers.image.description="Self-hosted Sudoku progressive web app" \
      org.opencontainers.image.source="https://github.com/fingo2409/sudoku" \
      org.opencontainers.image.licenses="MIT"

ENV SUDOKU_DB_PATH=/data/sudoku.sqlite3
COPY --from=build /out/sudoku /app/sudoku
COPY --from=build --chown=65532:65532 --chmod=0750 /out/data /data
COPY --from=build /out/licenses /licenses
COPY LICENSE /licenses/Sudoku-LICENSE

WORKDIR /app
USER 65532:65532
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 CMD ["/app/sudoku", "healthcheck"]
ENTRYPOINT ["/app/sudoku"]
