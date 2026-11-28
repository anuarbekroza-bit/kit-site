#!/bin/bash
# Раз в неделю: вышла ли новая стабильная версия сервиса WhatsApp (Evolution API).
# Если да — сообщение владельцу в бот сервера. Сам ничего не обновляет.
# Проверка без отправки: sudo evo-update-check.sh --dry
set -uo pipefail
STATE=/var/lib/evo-update-check; mkdir -p "$STATE"
CUR=${EVO_CUR:-$(grep -oE 'evolution-api:v[0-9]+\.[0-9]+\.[0-9]+' /opt/evolution/docker-compose.yml | head -1 | cut -d: -f2)}
LATEST=$(curl -fsS -m 30 'https://hub.docker.com/v2/repositories/evoapicloud/evolution-api/tags?page_size=100' | python3 -c '
import json, re, sys
tags = [t["name"] for t in json.load(sys.stdin).get("results", []) if re.fullmatch(r"v\d+\.\d+\.\d+", t["name"])]
tags.sort(key=lambda s: tuple(map(int, s[1:].split("."))))
print(tags[-1] if tags else "")') || { echo "Docker Hub не ответил"; exit 1; }
[ -n "$CUR" ] && [ -n "$LATEST" ] || { echo "Не удалось определить версии (сейчас: '$CUR', последняя: '$LATEST')"; exit 1; }
newer=$(python3 -c "import sys; a,b=[tuple(map(int,x[1:].split('.'))) for x in sys.argv[1:]]; print(1 if b>a else 0)" "$CUR" "$LATEST")
echo "сейчас: $CUR, последняя стабильная: $LATEST"
[ "$newer" = 1 ] || exit 0
[ "$(cat "$STATE/notified" 2>/dev/null)" = "$LATEST" ] && [ -z "${EVO_FORCE:-}" ] && exit 0   # уже сообщали об этой версии
[ "${1:-}" = "--dry" ] && { echo "(--dry: сообщение не отправляю)"; exit 0; }
MSG="🔔 <b>Вышла новая версия сервиса WhatsApp</b> (Evolution API): $LATEST. Сейчас стоит $CUR.
В новых версиях обычно закрывают найденные уязвимости. Обновлять — только с копией перед обновлением: напишите в чат с Claude «обнови Evolution API»."
[ -n "${EVO_TEST:-}" ] && MSG="🧪 <b>Проверка уведомления</b> (тест, ничего делать не нужно).
$MSG"
cd /opt/kit-app && printf '%s' "$MSG" | sudo -u kit env KIT_DATA=/var/lib/kit /usr/bin/node --disable-warning=ExperimentalWarning cli.js notify-owners \
  && { [ -n "${EVO_TEST:-}" ] || echo "$LATEST" > "$STATE/notified"; }
