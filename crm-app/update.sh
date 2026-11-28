#!/bin/bash
# Обновление кода CRM «Кит» на сервере из GitHub (папка crm-app). Данные и база не трогаются.
# Запуск:  ssh myserver "curl -fsSL https://raw.githubusercontent.com/anuarbekroza-bit/kit-site/main/crm-app/update.sh | sudo bash"
# Можно указать версию (коммит):  ... | sudo REF=<коммит> bash
set -euo pipefail
REF=${REF:-main}
APP=/opt/crm-app
DATA=/var/lib/crm
ENV_DIR=/etc/crm
ENV_FILE=$ENV_DIR/crm.env
UNIT=/etc/systemd/system/crm-app.service
[ "$(id -u)" = 0 ] || { echo "Запустите через sudo"; exit 1; }

say() { echo; echo "== $*"; }

say "1/4 Код CRM ($REF)"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
curl -fsSL "https://github.com/anuarbekroza-bit/kit-site/archive/$REF.tar.gz" | tar -xz -C "$TMP"
SRC=$(find "$TMP" -maxdepth 2 -type d -name crm-app | head -1)
[ -f "$SRC/server.js" ] || { echo "!! В архиве нет crm-app"; exit 1; }
rm -rf "$APP.new" && mkdir -p "$APP.new"
cp -r "$SRC/." "$APP.new/"
rm -f "$APP.new/update.sh"
node --check "$APP.new/server.js"
chown -R root:root "$APP.new"; chmod -R a+rX "$APP.new"
rm -rf "$APP.old"; [ -d "$APP" ] && mv "$APP" "$APP.old"; mv "$APP.new" "$APP"
echo "   Код: $APP (прошлая версия: $APP.old)"

say "2/4 Мастер-ключ для секретов CRM"
mkdir -p "$ENV_DIR"; chmod 755 "$ENV_DIR"
[ -f "$ENV_FILE" ] || touch "$ENV_FILE"
chown root:root "$ENV_FILE"; chmod 600 "$ENV_FILE"
if ! grep -q '^CRM_SECRET_KEY=' "$ENV_FILE"; then
  echo "CRM_SECRET_KEY=$(node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))")" >> "$ENV_FILE"
  echo "   Создан ($ENV_FILE). Не меняйте его: без него сохранённый ключ Evolution не прочитать."
else
  echo "   Уже есть"
fi
# общий служебный токен «бот сервера ↔ CRM» (вход через Telegram, снятие блокировки входа). Один и тот же в обоих файлах.
if ! grep -q '^INTERNAL_TOKEN=' "$ENV_FILE"; then
  TOK=$(grep -m1 '^INTERNAL_TOKEN=' /etc/kit/kit.env 2>/dev/null | cut -d= -f2- || true)
  [ -n "$TOK" ] || TOK=$(node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))")
  echo "INTERNAL_TOKEN=$TOK" >> "$ENV_FILE"; unset TOK
  echo "   Служебный токен связи с ботом сервера создан"
fi
if ! grep -q '^CRM_WA_HOOK_SECRET=' "$ENV_FILE"; then
  echo "CRM_WA_HOOK_SECRET=$(node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))")" >> "$ENV_FILE"
  echo "   Создан секрет для приёма сообщений WhatsApp"
fi
if ! grep -q "^EnvironmentFile=-$ENV_FILE" "$UNIT"; then
  sed -i "/^ExecStart=/i EnvironmentFile=-$ENV_FILE" "$UNIT"
  echo "   Служба crm-app теперь читает $ENV_FILE"
fi
systemctl daemon-reload

say "3/4 Ключ Evolution API (если на сервере стоит /opt/evolution)"
if [ -f /opt/evolution/.env ]; then
  export CRM_SECRET_KEY CRM_DATA="$DATA"
  CRM_SECRET_KEY=$(grep -m1 '^CRM_SECRET_KEY=' "$ENV_FILE" | cut -d= -f2-)
  { grep -m1 '^AUTHENTICATION_API_KEY=' /opt/evolution/.env | cut -d= -f2- \
    | (cd "$APP" && runuser -u crm -w CRM_SECRET_KEY,CRM_DATA -- node --disable-warning=ExperimentalWarning cli.js wa-key --if-empty) \
    | sed 's/^/   /'; } || echo "   Ключ не передан (Evolution не отвечает?) — можно вставить в CRM → WhatsApp"
  unset CRM_SECRET_KEY
else
  echo "   Evolution не установлен — пропускаю"
fi

say "4/4 Перезапуск CRM"
systemctl restart crm-app
for i in $(seq 1 20); do curl -fsS http://127.0.0.1:3100/api/health >/dev/null 2>&1 && break; sleep 0.5; done
if curl -fsS http://127.0.0.1:3100/api/health >/dev/null; then
  echo "   CRM работает"; echo; echo "== ГОТОВО"
else
  echo "!! CRM не запустилась — возвращаю прошлую версию"; journalctl -u crm-app -n 20 --no-pager
  rm -rf "$APP"; mv "$APP.old" "$APP"; systemctl restart crm-app; exit 1
fi
