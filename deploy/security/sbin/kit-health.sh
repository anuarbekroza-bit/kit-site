#!/bin/bash
# Быстрая проверка: службы, сайты, WhatsApp, боты. Секретов не выводит.
for s in kit-app crm-app nginx docker ssh; do printf '%s=%s ' $s "$(systemctl is-active $s)"; done; echo
for u in https://kit.r-agent.kz/ https://admin.r-agent.kz/admin/login https://crm.r-agent.kz/ https://crm.r-agent.kz/api/health; do curl -s -o /dev/null -m 10 -w "%{http_code} $u\n" "$u"; done
KEY=$(grep '^AUTHENTICATION_API_KEY=' /opt/evolution/.env | cut -d= -f2- | tr -d '"')
printf 'WhatsApp: '; curl -s -m 10 -H "apikey: $KEY" http://127.0.0.1:8080/instance/connectionState/kit | grep -o '"state":"[a-z]*"'
journalctl -u kit-app -n 200 --no-pager -o cat | grep -E '^(Telegram-бот|Бот сервера):' | tail -2
journalctl -u crm-app -n 200 --no-pager -o cat | grep -E 'Telegram-бот уведомлений' | tail -1
