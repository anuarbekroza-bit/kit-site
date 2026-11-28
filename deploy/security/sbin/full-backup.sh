#!/bin/bash
# Полная копия системы «Кит»: базы сайта и CRM, фото, код, настройки, данные WhatsApp.
# Кладёт в /var/backups/full/<дата>, хранит 14 последних. Доступ — только root.
set -euo pipefail
umask 077
ROOT=/var/backups/full
STAMP=$(TZ=Asia/Almaty date +%Y-%m-%d_%H%M)
DIR="$ROOT/$STAMP"
mkdir -p "$DIR"; chmod 700 "$ROOT" "$DIR"
NODE="/usr/bin/node --disable-warning=ExperimentalWarning"

# 1. Базы SQLite — согласованная копия (VACUUM INTO) от имени владельца базы
for app in kit crm; do
  T=$(mktemp -d /var/tmp/fullbk-$app.XXXX); chown $app:$app "$T"
  sudo -u $app $NODE -e "const{DatabaseSync}=require('node:sqlite');new DatabaseSync('/var/lib/$app/$app.db').exec(\"VACUUM INTO '$T/$app.db'\")"
  mv "$T/$app.db" "$DIR/$app.db"; rmdir "$T"; chown root:root "$DIR/$app.db"; chmod 600 "$DIR/$app.db"
done

# 2. Фото сайта, файлы WhatsApp в CRM
tar -czf "$DIR/files.tar.gz" -C / var/lib/kit/images var/lib/crm/media

# 3. Код и настройки: приложения, nginx, службы, ключи приложений, SSH, cron, сертификаты, Evolution
tar -czf "$DIR/config.tar.gz" -C / \
  opt/kit-app opt/crm-app opt/evolution \
  etc/nginx etc/kit etc/crm etc/ssh etc/cron.d etc/letsencrypt \
  $(cd / && ls -d etc/systemd/system/kit-*.service etc/systemd/system/kit-*.timer etc/systemd/system/crm-*.service etc/sudoers.d etc/fail2ban etc/ufw usr/local/sbin 2>/dev/null)

# 4. WhatsApp (Evolution API): дамп базы PostgreSQL и папка подключения
docker exec evolution_postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > "$DIR/evolution.pgdump"
tar -czf "$DIR/evolution-instances.tar.gz" -C /var/lib/docker/volumes/evolution_evolution_instances _data

# 5. Проверка и уборка: оставить 14 последних
test -s "$DIR/kit.db" && test -s "$DIR/crm.db" && test -s "$DIR/evolution.pgdump"
( cd "$DIR" && sha256sum * > SHA256SUMS )
ls -1d "$ROOT"/20* | sort | head -n -14 | xargs -r rm -rf
echo "OK $DIR $(du -sh "$DIR" | cut -f1)"
