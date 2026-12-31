#!/usr/bin/env bash
# Проверка scripts/nginx-media-csp.conf на настоящем nginx: временный экземпляр
# на своих портах, без root и без касания живого конфига. Гонять там, где есть
# nginx (тестовая нода): bash scripts/nginx-media-csp.test.sh
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
command -v nginx >/dev/null || PATH="$PATH:/usr/sbin"
command -v nginx >/dev/null || { echo "нет nginx — проверять негде"; exit 1; }

dir="$(mktemp -d)"
front=18931; back=18932
trap '[[ -f "$dir/pid" ]] && kill "$(cat "$dir/pid")" 2>/dev/null; rm -rf "$dir"' EXIT

cat > "$dir/nginx.conf" <<CONF
pid $dir/pid;
error_log $dir/error.log;
events {}
http {
  access_log off;
  client_body_temp_path $dir/b; proxy_temp_path $dir/p; fastcgi_temp_path $dir/f;
  uwsgi_temp_path $dir/u; scgi_temp_path $dir/s;
  include $here/nginx-media-csp.conf;
  server {
    listen 127.0.0.1:$back;
    location / { default_type ""; add_header Content-Type \$http_x_want_type always; return 200; }
  }
  server {
    listen 127.0.0.1:$front;
    location / {
      add_header Content-Security-Policy \$linkeon_media_csp always;
      proxy_pass http://127.0.0.1:$back;
    }
  }
}
CONF
nginx -p "$dir" -c "$dir/nginx.conf" 2>/dev/null
for _ in $(seq 1 30); do curl -s -o /dev/null "http://127.0.0.1:$front/" && break; sleep 0.1; done

fail=0
check() { # $1 — тип файла, $2 — ожидаемый CSP ('' = заголовка нет)
  local headers got type
  headers=$(curl -s -D - -o /dev/null -H "X-Want-Type: $1" "http://127.0.0.1:$front/" | tr -d '\r')
  type=$(sed -n 's/^[Cc]ontent-[Tt]ype: //p' <<<"$headers")
  got=$(sed -n 's/^[Cc]ontent-[Ss]ecurity-[Pp]olicy: //p' <<<"$headers")
  if [[ "$type" == "$1" && "$got" == "$2" ]]; then
    echo "  ✓ '$1' → '${got:-без CSP}'"
  else
    echo "  ✗ '$1': тип дошёл как '$type', CSP '$got', ожидали '$2'"; fail=1
  fi
}

echo "играет прямой ссылкой:"
for t in audio/mpeg audio/mp4 audio/x-m4a audio/ogg audio/wav audio/webm AUDIO/MPEG \
         'audio/webm;codecs=opus' 'audio/ogg; codecs=opus' video/mp4 video/webm video/quicktime; do check "$t" ''; done
echo "остаётся в песочнице:"
for t in text/html image/svg+xml application/xml text/xml application/pdf application/octet-stream image/png \
         audio/x+xml video/svg+xml audio/mpeg+xml 'audio/mpeg, text/html' 'audio/mpeg;codecs=a, text/html' \
         'audio/mpeg; charset=x' 'text/html; x=audio/mpeg' audio/unknown audio/ ''; do check "$t" sandbox; done
exit $fail
