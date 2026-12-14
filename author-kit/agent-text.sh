#!/bin/sh
# Extract text without hiding pdftotext failures behind a successful sed invocation.
set -eu
paper=${1:-paper}
if ! command -v pdftotext >/dev/null 2>&1; then
  echo "Install pdftotext (poppler-utils or brew install poppler) to build the agent edition." >&2
  exit 1
fi
temp=$(mktemp)
trap 'rm -f "$temp"' EXIT
pdftotext -enc UTF-8 -nopgbrk "$paper-agent.pdf" "$temp"
sed -E '/^ROAR 2027 .* agent edition$/d; /^page [0-9]+ of [0-9]+$/d' "$temp" > "$paper-agent.txt"
test -s "$paper-agent.txt"
