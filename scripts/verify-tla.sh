#!/usr/bin/env bash
set -euo pipefail
shopt -s nullglob

# Verify all TLA+ specifications in specs/*.tla with TLC.
#
# Discovery order for tla2tools.jar:
#   1. $TLA2TOOLS_JAR (explicit env override)
#   2. ./tools/tla2tools.jar
#   3. /usr/local/lib/tla2tools.jar
#   4. /opt/tla/tla2tools.jar
#   5. "$HOME/tla2tools.jar"
#
# Usage:
#   npm run verify:tla
#   TLA2TOOLS_JAR=/path/to/tla2tools.jar npm run verify:tla
#   bash scripts/verify-tla.sh ChatSearch SseClientSync

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SPECS_DIR="$ROOT_DIR/specs"

if ! command -v java >/dev/null 2>&1; then
  echo "error: 'java' not found in PATH." >&2
  echo "Install a JDK (Java 11+) and download tla2tools.jar from:" >&2
  echo "  https://github.com/tlaplus/tlaplus/releases/latest/download/tla2tools.jar" >&2
  echo "Then run: TLA2TOOLS_JAR=/path/to/tla2tools.jar npm run verify:tla" >&2
  exit 2
fi

JAR="${TLA2TOOLS_JAR:-}"
if [[ -z "$JAR" ]]; then
  for candidate in \
    "$ROOT_DIR/tools/tla2tools.jar" \
    "/usr/local/lib/tla2tools.jar" \
    "/opt/tla/tla2tools.jar" \
    "$HOME/tla2tools.jar"; do
    if [[ -f "$candidate" ]]; then
      JAR="$candidate"
      break
    fi
  done
fi

if [[ -z "$JAR" || ! -f "$JAR" ]]; then
  echo "error: tla2tools.jar not found." >&2
  echo "Download it to ./tools/tla2tools.jar or set TLA2TOOLS_JAR=/path/to/tla2tools.jar:" >&2
  echo "  mkdir -p tools && curl -fsSL -o tools/tla2tools.jar https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar" >&2
  exit 2
fi

EXPECTED_SHA256="${TLA2TOOLS_SHA256:-fdffef247f563ef6edbfd44958d2a82db79e7564e07cb673262d896353fa6713}"
if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_SHA256="$(sha256sum "$JAR" | awk '{print $1}')"
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL_SHA256="$(shasum -a 256 "$JAR" | awk '{print $1}')"
else
  echo "error: sha256sum/shasum required to verify tla2tools.jar checksum" >&2
  exit 2
fi
if [[ "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]]; then
  echo "error: tla2tools.jar SHA-256 mismatch (expected $EXPECTED_SHA256, got $ACTUAL_SHA256)" >&2
  exit 2
fi

SPECS=()
if [[ $# -gt 0 ]]; then
  for arg in "$@"; do
    name="${arg%.tla}"
    name="${name#specs/}"
    if [[ ! "$name" =~ ^[A-Za-z0-9_-]+$ ]]; then
      echo "error: invalid spec name '$arg'" >&2
      exit 2
    fi
    SPECS+=("$SPECS_DIR/${name}.tla")
  done
else
  for f in "$SPECS_DIR"/*.tla; do
    SPECS+=("$f")
  done
fi

if [[ ${#SPECS[@]} -eq 0 ]]; then
  echo "error: no .tla specifications found in $SPECS_DIR" >&2
  exit 1
fi

TMP_META="$(mktemp -d "${TMPDIR:-/tmp}/piroboros-tlc-XXXXXX")"
trap 'rm -rf "$TMP_META"' EXIT

PASSED=0
FAILED=0

for tla in "${SPECS[@]}"; do
  name="$(basename "$tla" .tla)"
  cfg="$SPECS_DIR/${name}.cfg"
  if [[ ! -f "$tla" ]]; then
    echo "FAIL  $name (missing $tla)" >&2
    FAILED=$((FAILED + 1))
    continue
  fi
  if [[ ! -f "$cfg" ]]; then
    echo "FAIL  $name (missing $cfg)" >&2
    FAILED=$((FAILED + 1))
    continue
  fi

  echo "==> Checking $name ($tla + $cfg)"
  if java -XX:+UseParallelGC -cp "$JAR" tlc2.TLC \
    -workers auto \
    -metadir "$TMP_META/$name" \
    -config "$cfg" \
    "$tla"; then
    echo "PASS  $name"
    PASSED=$((PASSED + 1))
  else
    echo "FAIL  $name" >&2
    FAILED=$((FAILED + 1))
  fi
done

echo ""
echo "TLC summary: $PASSED passed, $FAILED failed (out of ${#SPECS[@]} specs)"
if [[ $FAILED -gt 0 ]]; then
  exit 1
fi
