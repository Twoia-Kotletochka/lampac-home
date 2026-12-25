#!/usr/bin/env bash
# Установка self-hosted Lampac NextGen из этого пакета.
# Требуется: Docker + docker compose (плагин v2). Запускать на Linux-хосте.
#   ./install.sh
set -euo pipefail
cd "$(dirname "$0")"

echo "== Lampac self-hosted — установка =="

if ! command -v docker >/dev/null 2>&1; then
  echo "!! Docker не найден. Установите Docker и повторите." >&2
  exit 1
fi
docker compose version >/dev/null 2>&1 || { echo "!! Нужен Docker Compose v2 (docker compose)." >&2; exit 1; }

# Keep the pinned backup image by default. For an old offline archive containing
# only the :latest tag, use LAMPAC_IMAGE=ghcr.io/lampac-nextgen/lampac ./install.sh.
mkdir -p lampac-docker/config

# 1. Docker-образы из архива или реестра. Для первого запуска приложения
# всё равно нужны интернет либо отдельно сохранённые Lampa Web/TorrServer.
if [ -f lampac-image.tar ]; then
  echo "-> Загружаю Docker-образ из архива..."
  docker load -i lampac-image.tar
elif [ -f lampac-image.tar.gz ]; then
  echo "-> Загружаю Docker-образ из архива (gz)..."
  gunzip -c lampac-image.tar.gz | docker load
else
  echo "-> Образа в пакете нет — тяну из ghcr.io..."
  docker compose pull
fi

# 2. Пароль root, если ещё нет
if [ ! -s lampac-docker/config/passwd ]; then
  echo "-> Генерирую пароль root Lampac..."
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -base64 16 | tr -d '\n=+/' > lampac-docker/config/passwd
  else
    head -c 16 /dev/urandom | base64 | tr -d '\n=+/' > lampac-docker/config/passwd
  fi
  chmod 600 lampac-docker/config/passwd
  echo "   пароль root: $(cat lampac-docker/config/passwd)"
fi

# 3. Каталоги данных
mkdir -p cache data/ts data/dlna lampac-docker/database

# Generated IPTV URLs may contain expiring provider tokens. Keep them out of
# Git and use a harmless local placeholder until the first successful refresh.
if [ ! -s lampac-docker/plugins/uatv.js ]; then
  cp lampac-docker/plugins/uatv.example.js lampac-docker/plugins/uatv.js
fi

# The running image writes as UID/GID 1000. Root-created bind mounts otherwise
# cause SQLite Error 14 and denied access to TorrServer settings at first boot.
if [ "$(id -u)" != 1000 ]; then
  if [ "$(id -u)" = 0 ]; then
    OWNER_CMD=(chown)
  elif command -v sudo >/dev/null 2>&1; then
    OWNER_CMD=(sudo chown)
  else
    echo "!! Нужны права sudo для каталогов UID/GID 1000. Повторите установку с sudo." >&2
    exit 1
  fi
  # Only top-level application directories. Never recursively chown movies or
  # an external library supplied through LAMPAC_DLNA_DIR.
  for directory in cache data/ts data/dlna lampac-docker/database; do
    [ -L "$directory" ] || "${OWNER_CMD[@]}" 1000:1000 "$directory"
  done
  "${OWNER_CMD[@]}" 1000:1000 lampac-docker/config/passwd
fi

# 4. Запуск
echo "-> Запускаю контейнер..."
docker compose up -d

# This is needed locally too. Do not start auth/tunnel or require external
# credentials unless the operator explicitly runs edge/setup.sh.
echo "-> Запускаю сервис выгрузки .torrent..."
docker compose -f edge/docker-compose.yaml up -d torrent-export

# Failure must not prevent local playback or destroy a restored playlist.
if command -v curl >/dev/null 2>&1 && command -v python3 >/dev/null 2>&1; then
  echo "-> Обновляю IPTV из публичных источников..."
  if bash lampac-docker/refresh_uatv.sh; then
    echo "-> IPTV обновлено."
  else
    echo "!! IPTV не обновилось; прежний список сохранён. См. lampac-docker/uatv-refresh.log." >&2
  fi
else
  echo "-> Для IPTV установите curl и python3, затем запустите bash lampac-docker/refresh_uatv.sh."
fi

# 5. (опц.) авто-обновление украинского IPTV-плейлиста раз в сутки
if command -v crontab >/dev/null 2>&1 && [ -f lampac-docker/refresh_uatv.sh ]; then
  chmod +x lampac-docker/refresh_uatv.sh
  DIR="$(pwd)/lampac-docker"
  ( (crontab -l 2>/dev/null || true) | awk -v job="$DIR/refresh_uatv.sh" 'index($0,job)==0'; echo "30 5 * * * \"$DIR/refresh_uatv.sh\"" ) | crontab - 2>/dev/null && \
    echo "-> Cron авто-обновления IPTV поставлен (05:30)."
fi

# локальный IP хоста — только для подсказки
IP=$(hostname -I 2>/dev/null | awk '{print $1}' || true)
[ -z "$IP" ] && IP="<IP-этого-сервера>"

cat <<EOF

== Готово! ==
Адрес сервера в конфиги вписывать НЕ нужно — Lampac подставляет его сам
(переменная {localhost}) по тому адресу, по которому вы к нему обращаетесь.

Веб-Lampa:             http://$IP:9118
Плагин для Lampa (ТВ): Настройки -> Расширения -> http://$IP:9118/on.js
  (это единственный адрес, который вводится вручную — на нём завязано остальное)
Парсер торрентов:      Jackett, настроится сам
TorrServer:            http://$IP:9118/ts
EOF
