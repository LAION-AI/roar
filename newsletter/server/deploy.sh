#!/bin/sh
# Build ROAR news for Linux and install it on the server.
# First-time setup on the server is described in README.md.
set -eu
cd "$(dirname "$0")"

HOST=${DEPLOY_HOST:-bude}
DIR=${DEPLOY_DIR:-/mnt/md3/laion-roar/newsletter}

bun install --frozen-lockfile
bunx tsc --noEmit -p .
bun build src/main.ts --compile --target=bun-linux-x64 --outfile dist/roar-news

scp dist/roar-news "$HOST:$DIR/bin/roar-news.new"
scp roar-news.service "$HOST:/etc/systemd/system/roar-news.service"
ssh "$HOST" "chmod 755 $DIR/bin/roar-news.new && mv $DIR/bin/roar-news.new $DIR/bin/roar-news \
  && systemctl daemon-reload && systemctl restart roar-news && sleep 1 \
  && systemctl --no-pager --lines=5 status roar-news"
