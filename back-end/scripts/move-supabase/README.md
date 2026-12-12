# Перенос UyTap на новый проект Supabase

Скрипты переносят: схему (через наши миграции), данные таблиц `public`, файлы всех бакетов Storage,
и переписывают в базе ссылки `https://<старый>.supabase.co/...` на новый проект.
Supabase Auth / Realtime проект не использует (своя авторизация через JWT и `users`), их переносить не нужно.
`JWT_SECRET` наш собственный — после переезда пользователей не разлогинит.

Старый проект скрипты **только читают**. Все записи идут в `NEW_*`; есть защиты от перепутанных ключей.

Все команды — из папки `back-end/`.

---

## 0. Подготовка (один раз)

1. На новом аккаунте создайте проект: **тот же регион**, что у старого (Settings → General → Region), Postgres 17.
2. Запустите **Docker Desktop** (pg_dump/psql берутся из образа `postgres:17-alpine`).
3. Скопируйте `scripts/move-supabase/env.move.example` → `scripts/move-supabase/.env.move` и заполните ключи
   обоих проектов. Для `*_DATABASE_URL` берите **Session pooler** (кнопка *Connect* в дашборде):
   прямой `db.<ref>.supabase.co` доступен только по IPv6 и из Docker обычно не подключается.

## 1. Схема в новой базе

```powershell
$env:DATABASE_URL = "<NEW_DATABASE_URL>"; npm run migrate; Remove-Item Env:DATABASE_URL
```

Проверьте в выводе, что применились все миграции без ошибок.

## 2–4. Репетиция переноса данных (без остановки сайта)

```powershell
node scripts/move-supabase/db-copy.mjs dump          # 2. выгрузка данных старой базы
node scripts/move-supabase/prepare-target.mjs        # 3. очистка таблиц в новой (там сиды из миграций)
node scripts/move-supabase/db-copy.mjs restore       # 4. загрузка в новую
```

Если `restore` падает с ошибкой про колонку/таблицу — схема прода разошлась с миграциями.
Пришлите ошибку, разберём (новую миграцию добавлять, а не править старые).

## 5. Файлы Storage

```powershell
node scripts/move-supabase/copy-storage.mjs
```

Создаст бакеты (`avatars`, `banners`, `verification-docs`, `app-settings`, …) с теми же настройками
public/private и скопирует файлы. Повторный запуск докачивает только недостающее.

## 6. Ссылки на картинки в базе

```powershell
node scripts/move-supabase/rewrite-urls.mjs          # сухой прогон: что и где поменяется
node scripts/move-supabase/rewrite-urls.mjs --apply  # замена
```

## 7. Сверка

```powershell
node scripts/move-supabase/verify.mjs
```

Сравнивает число строк по таблицам, последовательности, файлы в бакетах, остатки старых ссылок.

## 8. Проверка приложения на новой базе (локально)

В `back-end/.env` временно подставьте новые `SUPABASE_URL`, `SUPABASE_KEY`, `DATABASE_URL`,
запустите `npm run dev` + фронт и пройдите: вход, каталог с фото, карточка, создание объявления
с фото, профиль/аватар, баннеры, админка, страница тарифов.

---

## 9. Финальное переключение (боевое)

Между репетицией и переключением на старом проекте появились новые данные, поэтому шаги
повторяются уже при остановленной записи. Обычно занимает 10–20 минут.

1. **Остановить запись в старую базу:** в Render у бэкенда — *Suspend* (или поставить
   временную заглушку). Не принимать платежи в это окно: проверьте, что нет платежей
   в статусе ожидания (`payments.status` = `pending` / `processing`), иначе колбэк O!Dengi придёт в старую базу.
2. Повторить перенос данных:
   ```powershell
   node scripts/move-supabase/db-copy.mjs dump
   node scripts/move-supabase/prepare-target.mjs --force
   node scripts/move-supabase/db-copy.mjs restore
   node scripts/move-supabase/copy-storage.mjs
   node scripts/move-supabase/rewrite-urls.mjs --apply
   node scripts/move-supabase/verify.mjs
   ```
3. **Render → бэкенд → Environment:** `SUPABASE_URL`, `SUPABASE_KEY` (service_role нового проекта),
   `DATABASE_URL` (новый, Session pooler или Direct, если Render ходит по IPv6 — проще pooler).
4. **Render → фронтенд → Environment:** `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_URL`.
   `NEXT_PUBLIC_*` вшивается при сборке — выберите **Save, rebuild and deploy**.
5. Включить бэкенд обратно, проверить `/api/health` и ключевые сценарии на проде.
6. В `front-end/next.config.mjs` захардкожен хост старого проекта в `images.remotePatterns` —
   заменить на новый (шаблон `*.supabase.co` и так его покрывает, это для чистоты).
7. Старый проект **не удалять** 1–2 недели — это откат: вернуть старые переменные в Render.
8. Удалить дамп `%USERPROFILE%\uytap-supabase-move\data.sql` (в нём персональные данные)
   и файл `.env.move`; при желании перевыпустить ключи старого проекта.

## Если что-то пошло не так

- Новый проект можно чистить и перезаливать сколько угодно: `prepare-target.mjs --force` → `restore`.
- До шага 9.3 прод работает на старой базе — откат не нужен.
- После шага 9.3 откат = вернуть старые переменные в Render (данные, созданные за это время в новой базе, придётся донести вручную).
