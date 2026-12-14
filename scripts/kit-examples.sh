#!/bin/sh
# Build the same verified example files and self-contained kit ZIP locally and in CI.
set -eu
cd "$(dirname "$0")/.."
dest="$PWD/${1:-public}"
out="$dest/author-kit"
mkdir -p "$out" "$dest/downloads"
cd author-kit
if [ "${2:-}" = "--pin" ]; then
  make verify ROAR_CHECK_FLAGS="--pin --strict"
else
  make verify
fi
cp paper-human.pdf "$out/roar2027-example-human.pdf"
cp paper-agent.pdf "$out/roar2027-example-agent.pdf"
cp paper-agent.txt "$out/roar2027-example-agent.txt"
cp paper-agent.roar.json "$out/roar2027-example.roar.json"
cp generation-log.jsonl "$out/roar2027-example-log.jsonl"
cp reproduce.json "$out/roar2027-example-reproduce.json"
cp .roar/full.json "$out/roar2027-example-results.json"
cp data/trials.csv "$out/roar2027-example-trials.csv"
for edition in human agent; do
  pdftoppm -jpeg -jpegopt quality=82 -f 1 -l 1 -scale-to-x 640 -scale-to-y -1 -singlefile \
    "paper-$edition.pdf" "$out/example-$edition-p1"
done

# An explicit allowlist keeps local files and Git metadata out of the published archive.
# Start fresh so zip never carries removed files forward from an earlier build.
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
zip -X -q "$stage/kit.zip" .gitignore roar2027.cls paper.tex references.bib \
  data/detection_rate.csv data/trials.csv data/findings.tex experiment.py environment.txt \
  reproduce.json roar_reproduce.py Makefile build.sh agent-text.sh DEPENDS.txt README.md \
  AGENTS.md RUBRIC.md LOGS.md REPRODUCE.md roar-log.schema.json roar_check.py generation-log.jsonl
if [ "${2:-}" = "--pin" ]; then
  # A release has a real commit. Keep its record separate from the author's own .roar/.
  mkdir "$stage/example-snapshot"
  cp .roar/submission.json .roar/source.tar "$stage/example-snapshot/"
  (cd "$stage" && zip -X -q kit.zip example-snapshot/submission.json example-snapshot/source.tar)
fi
mv "$stage/kit.zip" "$dest/downloads/roar2027-author-kit.zip"
