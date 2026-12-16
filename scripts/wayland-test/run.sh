#!/bin/bash
# Build and run the headless GNOME Wayland host-target e2e rig in Docker.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
IMAGE="${RIDEALONG_WAYLAND_IMAGE:-ridealong-wayland-test}"
DRIVER="${RIDEALONG_E2E_DESKTOP_BIN:-$ROOT/driver/target/release/ridealong-desktop}"
OUT_DIR="${RIDEALONG_E2E_OUT_DIR:-/tmp/ridealong-wayland-e2e-out}"

if [ ! -x "$DRIVER" ]; then
  echo "release driver not found at $DRIVER; run: lg run -- env CARGO_BUILD_JOBS=2 cargo build --release --manifest-path driver/Cargo.toml" >&2
  exit 1
fi
if [ ! -e "$ROOT/viewer/node_modules/ws" ]; then
  echo "viewer/node_modules is missing; run npm ci in viewer first" >&2
  exit 1
fi

docker build -t "$IMAGE" "$HERE"

STAGING="$(mktemp -d "${TMPDIR:-/tmp}/ridealong-wayland-repo.XXXXXX")"
cleanup() {
  rm -rf "$STAGING"
}
trap cleanup EXIT

tar -C "$ROOT" \
  --exclude=./.git \
  --exclude=./driver/target \
  --exclude=./viewer/node_modules \
  --exclude=./node_modules \
  -cf - . | tar -C "$STAGING" -xf -
cp -rL "$ROOT/viewer/node_modules" "$STAGING/viewer/node_modules"
mkdir -p "$OUT_DIR"

RESOLVED_OUT="$(cd "$OUT_DIR" && pwd)"
set +e
docker run --rm --name ridealong-wayland-e2e \
  -v "$STAGING:/repo:ro" \
  -v "$DRIVER:/driver:ro" \
  -v "$RESOLVED_OUT:/out" \
  -e RIDEALONG_E2E_OUT_DIR=/out \
  -e RIDEALONG_E2E_DESKTOP_BIN=/driver \
  -e RIDEALONG_WAYLAND_EXTENSION="${RIDEALONG_WAYLAND_EXTENSION:-1}" \
  -e RIDEALONG_E2E_PORT="${RIDEALONG_E2E_PORT:-16194}" \
  "$IMAGE"
RC=$?
set -e
exit $RC
