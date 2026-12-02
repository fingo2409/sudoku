#!/bin/sh

set -eu

unformatted_go=$(find . -name '*.go' -print0 | xargs -0 gofmt -l)
if [ -n "$unformatted_go" ]; then
  printf 'Go files need gofmt:\n%s\n' "$unformatted_go"
  exit 1
fi

npm run prettier:check
