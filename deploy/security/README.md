# Защита сервера «Кит» (сайт, админка, CRM)

Настройки, которые стоят на сервере с 28.11.2026. Здесь лежат их копии: при переустановке их можно вернуть как было.
Секретов в этой папке нет.

## Что включено

| Что | Где на сервере | Файл здесь |
|---|---|---|
| Файрвол ufw: снаружи открыты только 22, 80, 443 | `ufw` | — (`ufw allow 22/tcp; ufw allow 80/tcp; ufw allow 443/tcp; ufw --force enable`) |
| fail2ban: 5 неудачных входов по SSH за 10 мин → бан на 1 час | `/etc/fail2ban/jail.d/kit.local` | `fail2ban-kit.local` |
| fail2ban для сайтов: >10 отказов лимита на входе/форме за 10 мин → бан на 1 час **только портов 80 и 443** (SSH не трогает) | там же, `[nginx-limit]` | `fail2ban-kit.local` |
| Вход под root по SSH запрещён | `/etc/ssh/sshd_config.d/00-hardening.conf` | `sshd-00-hardening.conf` |
| Лимиты частоты запросов (форма заявки, вход, общий) | `/etc/nginx/conf.d/kit-limits.conf` | `nginx/kit-limits.conf` |
| Скрытые файлы (`.git`, `.env`, `.gitignore`…) не отдаются ни на одном адресе; `server_tokens off` | `sites`, `crm.r-agent.kz`, `/etc/nginx/nginx.conf` | `nginx/sites`, `nginx/crm.r-agent.kz` |
| Пустой сервер по умолчанию (по IP ничего не открывается) | `/etc/nginx/sites-available/00-default` | `nginx/00-default` |
| Заголовки HSTS, X-Frame-Options, CSP; закрытые служебные адреса | `/etc/nginx/sites-available/sites`, `/etc/nginx/sites-enabled/crm.r-agent.kz` | `nginx/sites`, `nginx/crm.r-agent.kz` |
| Полная ночная копия (04:00 по Астане, хранится 14). Пробное восстановление 28.11.2026 — цифры копии и рабочих баз совпали | `/etc/cron.d/full-backup`, `/usr/local/sbin/full-backup.sh` | `cron-full-backup`, `sbin/full-backup.sh` |
| Раз в неделю (пн 10:00): вышла ли новая версия Evolution API → сообщение владельцу в бот сервера | `/etc/cron.d/evo-update-check`, `/usr/local/sbin/evo-update-check.sh` | `cron-evo-update-check`, `sbin/evo-update-check.sh` |

`server-app/install.sh` сам пишет `kit-limits.conf`, файл `sites` с этой защитой и включает `server_tokens off` — повторная установка её не сотрёт.

## Права сотрудников (CRM)

Продавец видит своих клиентов и новых «ничьих» (чтобы нажать «Взял»), руководитель — всех, разработчик — никого, владелец — всё. Проверяется на сервере, не только на экране. Каждое открытие карточки клиента (чат или сделка) пишется в журнал `client_views` (не чаще раза в 10 минут на сотрудника и клиента); журнал видит только владелец — раздел «Сотрудники и доступ». Открытие заявок с сайта пишется в журнал админки.

## Вход в админку и CRM

1. Логин и пароль. Лимиты неверных попыток: 5 за 15 мин с адреса, 10 за час на логин, 50 за час на всю систему (`loginguard.js`, хранится в базе).
2. 6 цифр из Google Authenticator или резервный код (`twofa.js`). Настройка — при первом входе.
3. Новое устройство — только после кнопки «✅ Это я» владельца в боте сервера (`devices.js`, `approvals.js`). Знакомое устройство — просто уведомление в Telegram.

Приложение сайта и CRM общаются через `127.0.0.1` с общим токеном `INTERNAL_TOKEN` (одинаковый в `/etc/kit/kit.env` и `/etc/crm/crm.env`; установщики создают его сами).

## Аварийные команды (консоль хостера, `sbin/`)

| Команда | Что делает |
|---|---|
| `sudo kit-unlock` | снять блокировку входа после неверных паролей (то же — кнопка «🔓» в боте сервера) |
| `sudo kit-device-ok` | подтвердить вход с нового устройства, если Telegram недоступен |
| `sudo kit-2fa-off <логин>` | сбросить Google Authenticator (потерян телефон) — при следующем входе настроить заново |
| `sudo fail2ban-client set sshd unbanip <адрес>` | снять бан адреса |
| `sudo kit-health.sh` | быстрая проверка: службы, сайты, WhatsApp, боты |
| `sudo evo-update-check.sh --dry` | проверить, вышла ли новая версия Evolution API (без сообщения) |

Скрипты из `sbin/` кладутся в `/usr/local/sbin/` с правами 755 (`full-backup.sh`, `kit-health.sh` — 700).

## Библиотеки

QR-код для Google Authenticator рисует [qrcode 1.5.4](https://github.com/soldair/node-qrcode) (MIT) с зависимостью [dijkstrajs](https://github.com/tcort/dijkstrajs) (MIT) — только ядро, лежит в `vendor/` каждого приложения.
