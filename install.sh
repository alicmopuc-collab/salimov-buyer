#!/usr/bin/env bash
# Установка Salimov Buyer на чистый сервер Ubuntu 22.04/24.04 (запускать от root).
# Повторный запуск обновляет сайт до последней версии и сохраняет данные.
set -euo pipefail
REPO="${REPO:-https://github.com/alicmopuc-collab/salimov-buyer.git}"
APP=/opt/salimov/app
DATA=/var/lib/salimov
ENVF=/etc/salimov.env

[ "$(id -u)" = 0 ] || { echo "Запустите от root: sudo bash install.sh"; exit 1; }

if [ ! -f "$ENVF" ]; then
  read -rp "Домен сайта (например salimovbuyer.com): " DOMAIN
  while :; do read -rsp "Придумайте пароль для админки (от 8 символов): " ADMIN_PASSWORD; echo; [ ${#ADMIN_PASSWORD} -ge 8 ] && break; echo "Слишком короткий."; done
  read -rp "Токен Telegram-бота (Enter, чтобы пропустить): " TG_TOKEN
  read -rp "Ваш Telegram chat id (Enter, чтобы пропустить): " TG_CHAT
  umask 077
  cat > "$ENVF" <<EOV
PORT=3000
HOST=127.0.0.1
DATA_DIR=$DATA
SITE_URL=https://$DOMAIN
DOMAIN=$DOMAIN
ADMIN_PASSWORD=$ADMIN_PASSWORD
TELEGRAM_BOT_TOKEN=$TG_TOKEN
TELEGRAM_CHAT_ID=$TG_CHAT
EOV
  umask 022
fi
if [ -n "${NEW_DOMAIN:-}" ]; then
  echo "==> Новый домен: $NEW_DOMAIN"
  sed -i "s|^DOMAIN=.*|DOMAIN=$NEW_DOMAIN|; s|^SITE_URL=.*|SITE_URL=https://$NEW_DOMAIN|" "$ENVF"
fi
DOMAIN=$(grep '^DOMAIN=' "$ENVF" | cut -d= -f2-)

echo "==> Пакеты"
export DEBIAN_FRONTEND=noninteractive
command -v caddy >/dev/null || rm -f /etc/apt/sources.list.d/caddy-stable.list
apt-get update -y
apt-get install -y curl git ca-certificates gnupg debian-keyring debian-archive-keyring apt-transport-https

if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]; then
  echo "==> Node.js 22"
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi

if ! command -v caddy >/dev/null; then
  echo "==> Caddy (HTTPS-сертификат выпускается автоматически)"
  rm -f /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -y || true
  if ! apt-get install -y caddy; then
    # Ubuntu repo without caddy: try the official repo
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg || true
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list || rm -f /etc/apt/sources.list.d/caddy-stable.list
    { apt-get update -y && apt-get install -y caddy; } || rm -f /etc/apt/sources.list.d/caddy-stable.list
  fi
fi
command -v caddy >/dev/null || { echo "Не удалось установить Caddy. Пришлите скриншот этого экрана."; exit 1; }
mkdir -p /etc/caddy

echo "==> Код сайта"
id salimov >/dev/null 2>&1 || useradd -r -m -d /opt/salimov -s /usr/sbin/nologin salimov
if [ -d "$APP/.git" ]; then git -C "$APP" pull --ff-only; else git clone --depth 1 "$REPO" "$APP"; fi
chmod 755 /opt/salimov && chmod -R a+rX "$APP"
mkdir -p "$DATA" && chown -R salimov:salimov "$DATA" && chmod 750 "$DATA"

cat > /etc/systemd/system/salimov.service <<EOS
[Unit]
Description=Salimov Buyer
After=network-online.target
[Service]
User=salimov
EnvironmentFile=$ENVF
WorkingDirectory=$APP
ExecStart=/usr/bin/node --disable-warning=ExperimentalWarning $APP/server.js
Restart=always
RestartSec=3
[Install]
WantedBy=multi-user.target
EOS

cat > /etc/caddy/Caddyfile <<EOC
$DOMAIN, www.$DOMAIN {
	encode gzip
	request_body {
		max_size 20MB
	}
	reverse_proxy 127.0.0.1:3000
}
EOC

cat > /usr/local/bin/salimov-update <<'EOU'
#!/bin/bash
# Обновляет сайт из GitHub, если там есть новая версия.
set -e
cd /opt/salimov/app
git fetch -q origin main
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] && { [ -t 1 ] && echo "Уже последняя версия"; exit 0; }
git reset -q --hard origin/main
chmod -R a+rX /opt/salimov/app
systemctl restart salimov
echo "Сайт обновлён: $(git log -1 --format=%s)"
EOU
chmod 755 /usr/local/bin/salimov-update
cat > /etc/systemd/system/salimov-update.service <<'EOU'
[Unit]
Description=Salimov Buyer auto-update
[Service]
Type=oneshot
ExecStart=/usr/local/bin/salimov-update
EOU
cat > /etc/systemd/system/salimov-update.timer <<'EOU'
[Unit]
Description=Salimov Buyer auto-update every 10 minutes
[Timer]
OnBootSec=2min
OnUnitActiveSec=10min
[Install]
WantedBy=timers.target
EOU

systemctl daemon-reload
systemctl enable --now salimov-update.timer
systemctl enable --now salimov
systemctl restart salimov
systemctl reload caddy || systemctl restart caddy
sleep 2
systemctl is-active --quiet salimov && echo "==> Готово: https://$DOMAIN  (админка: https://$DOMAIN/#admin)" || { echo "Сайт не запустился:"; journalctl -u salimov -n 30 --no-pager; exit 1; }
