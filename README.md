# Salimov Buyer

Сайт байер-сервиса: покупатель выбирает раздел, оставляет заявку с фото и размером, владелец отвечает ценой и сроком из админки, покупатель принимает предложение. Каждая новая заявка сразу приходит в Telegram вместе с фото.

- `lib/core.js`: логика API (заявки, ответы, админка, Telegram).
- `server.js`: сервер для своего VPS (Node.js 22.13+, встроенный SQLite, без зависимостей).
- `api/main.js` + `vercel.json`: тот же сайт на Vercel, данные в Upstash Redis.
- `public/index.html`: сайт и админка (`/#admin`, вход по паролю).
- Данные: `DATA_DIR` (база `salimov.db` и папка `uploads/` с фото).

## Запуск на Vercel (бесплатно)

1. Войдите на [vercel.com](https://vercel.com) через GitHub, нажмите **Add New → Project**, выберите репозиторий `salimov-buyer`, нажмите **Deploy** (настройки не меняйте).
2. В проекте откройте **Storage → Create Database → Upstash (Redis)**, бесплатный план, регион Frankfurt, подключите к проекту. Переменные `KV_REST_API_URL` и `KV_REST_API_TOKEN` добавятся сами.
3. **Settings → Environment Variables**: добавьте `ADMIN_PASSWORD` (пароль админки), `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `SITE_URL` (например `https://salimovbuyer.com`).
4. **Deployments → … → Redeploy**, чтобы переменные применились.
5. Домен: **Settings → Domains → Add** `salimovbuyer.com` и сделайте у регистратора записи, которые покажет Vercel.
6. Откройте `/#admin`, войдите и нажмите «Проверить Telegram».

Фото хранятся в Redis (бесплатно 256 МБ, это примерно 1000–2000 фото). Удаляйте старые заявки из админки, чтобы место освобождалось.

## Запуск на своём сервере

1. **Сервер.** Купите VPS с Ubuntu 22.04 или 24.04, 1 ГБ памяти достаточно (Timeweb Cloud, Beget, Selectel, REG.RU и т.п., около 300–500 ₽ в месяц). Сохраните IP-адрес и пароль root.
2. **Домен.** Купите домен (например `salimovbuyer.com`) и в его DNS создайте две A-записи: `@` и `www`, обе на IP сервера.
3. **Установка.** Подключитесь к серверу (`ssh root@IP`) и выполните:
   ```
   bash <(curl -fsSL https://raw.githubusercontent.com/alicmopuc-collab/salimov-buyer/main/install.sh)
   ```
   Скрипт спросит домен, пароль для админки, токен Telegram-бота и chat id. HTTPS-сертификат выпускается автоматически.
4. Откройте `https://ваш-домен/#admin`, войдите и нажмите «Проверить Telegram».

**Обновление** сайта: та же команда из шага 3, данные сохраняются.
**Резервная копия**: папка `/var/lib/salimov` (база и фото).
**Настройки** (пароль, Telegram): файл `/etc/salimov.env`, после правки `systemctl restart salimov`.

## Локально

```
ADMIN_PASSWORD=test123 npm start   # http://localhost:3000
```

## Переменные окружения

| Переменная | Назначение |
|---|---|
| `ADMIN_PASSWORD` | пароль входа в админку |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | куда присылать заявки |
| `SITE_URL` | адрес сайта, для ссылки в уведомлениях |
| `DATA_DIR` | где хранить базу и фото (по умолчанию `./data`) |
| `PORT`, `HOST` | порт и адрес (по умолчанию 3000 и 0.0.0.0) |
