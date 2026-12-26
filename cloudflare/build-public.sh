#!/usr/bin/env bash
# Copy public static files from the repo root into cloudflare/public
# (the directory served by the Worker's ASSETS binding).
set -euo pipefail
cd "$(dirname "$0")"
ROOT=".."
rm -rf public
mkdir -p public

for f in index.html app.js styles.css consent.js privacy.html terms.html refund.html abuse.html \
         logo.svg logo.png favicon.ico favicon-32.png favicon-16.png og-image.png icon-192.png \
         apple-touch-icon.png site.webmanifest robots.txt sitemap.xml \
         links.json 404.html; do
  cp "$ROOT/$f" "public/$f"
done

# IndexNow key file(s) at repo root (32-hex-char .txt)
for f in "$ROOT"/[0-9a-f]*.txt; do
  [ -e "$f" ] && cp "$f" "public/$(basename "$f")"
done

cp -R "$ROOT/blog" public/blog

echo "public/ built: $(find public -type f | wc -l) files"
