# DB Archive — серверна частина

REST API для панелі керування автоматичною архівацією, яка працює всередині самої бази даних. Застосунок не переносить дані сам: він встановлює архіватор у PostgreSQL (pg_cron) або MySQL (Event Scheduler), створює політики, запускає архівацію і відновлення через процедури бази та читає журнал запусків.

Стек: NestJS 12, TypeScript, `pg`, `mysql2`, Swagger (OpenAPI), Vitest.

---

## Структура

```
src/
├── main.ts                 точка входу, Swagger на /api/docs
├── app.setup.ts            глобальний префікс /api, ValidationPipe, фільтр помилок БД
├── app.module.ts           кореневий модуль
├── archiver/               архівація: політики, запуски, відновлення, розклад
│   ├── archiver.controllers.ts   REST-маршрути для архіватора
│   ├── archiver.service.ts       логіка: установка, запуск, dry-run, відновлення
│   ├── archiver.dto.ts           DTO і методи (ttl, partition, cold_score)
│   └── dialects/                 SQL-діалекти: pg.dialect.ts, mysql.dialect.ts
├── connections/            підключення до баз: CRUD, перевірка, шифрування паролів
│   ├── connections.controller.ts
│   ├── connections.service.ts
│   └── connections.repository.ts   зберігання в app_meta
├── drivers/                драйвери баз
│   ├── db-driver.ts              спільний інтерфейс
│   ├── pg.driver.ts              PostgreSQL (pg)
│   ├── mysql.driver.ts           MySQL (mysql2)
│   ├── driver-registry.service.ts  вибір драйвера за engine
│   └── mysql-script.ts           розбиття SQL-скриптів з DELIMITER
├── database/               пул підключень до app_meta (PostgreSQL)
├── health/                 GET /api/health
└── common/                 шифрування паролів, фільтр помилок, engine
```

Архівні процедури лежать не тут, а в `db/archiver/` (`postgres/` і `mysql/`). Бекенд встановлює їх у базу через метод `install`.

---

## Запуск

Передумови: Node.js, pnpm, запущені бази з `docker-compose.yml` у корені проєкту. Змінні середовища — у файлі `.env` у корені (шаблон: `.env.example`).

```bash
cd apps/backend
pnpm install
pnpm run start:dev
```

Після запуску:
- API: `http://localhost:3000/api`
- Swagger UI: `http://localhost:3000/api/docs`
- OpenAPI JSON: `http://localhost:3000/api/docs/openapi.json`

Збірка: `pnpm run build`. Запуск зібраного коду: `pnpm run start:prod`.

---

## Змінні середовища

| Змінна | Обов'язкова | Опис |
|---|---|---|
| `PG_HOST`, `PG_PORT`, `PG_USER`, `PG_PASSWORD` | так | підключення до PostgreSQL, де зберігаються дані застосунку (`app_meta`) |
| `META_DB` | так | назва бази застосунку (`app_meta`) |
| `ENCRYPTION_KEY` | так | 32 байти в base64, для шифрування паролів підключень (AES-256-GCM). Без неї сервер не стартує |
| `PORT` | ні | порт HTTP, за замовчуванням 3000 |
| `PG_DB`, `MYSQL_*` | ні | демо-підключення за замовчуванням, якщо їх немає в `app_meta` |

Ключ шифрування генерується так:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

---

## Маршрути API

Усі маршрути мають префікс `/api`. Повний опис з параметрами і схемами — у Swagger.

**Підключення** (`connections`)

| Метод | Шлях | Опис |
|---|---|---|
| GET | `/connections` | список підключень |
| POST | `/connections` | створити підключення |
| GET | `/connections/{id}` | одне підключення |
| PATCH | `/connections/{id}` | змінити підключення |
| DELETE | `/connections/{id}` | видалити підключення |
| POST | `/connections/{id}/test` | перевірити доступ до бази |

**Архіватор** (`connections/{connectionId}/...`)

| Метод | Шлях | Опис |
|---|---|---|
| GET | `/capabilities` | що вміє база: scheduler, S3, встановлений пакет |
| POST | `/install` | встановити архіватор у базу |
| GET | `/tables` | таблиці бази з колонками дат |
| GET | `/tables/{table}/age` | розподіл віку рядків |
| GET | `/policies` | список політик |
| POST | `/policies` | створити політику (`ttl`, `partition`, `cold_score`) |
| GET | `/policies/{policyId}` | одна політика |
| PATCH | `/policies/{policyId}` | змінити політику |
| DELETE | `/policies/{policyId}` | видалити політику |
| POST | `/policies/{policyId}/schedule` | увімкнути розклад |
| POST | `/policies/{policyId}/unschedule` | вимкнути розклад |
| GET | `/policies/{policyId}/preview` | dry-run: скільки рядків або партицій буде архівовано |
| POST | `/policies/{policyId}/run` | запустити архівацію (асинхронно, прогрес у журналі) |
| GET | `/runs?policyId=&limit=` | журнал запусків |
| POST | `/runs/{runId}/restore` | відновити дані з успішного запуску |
| GET | `/scheduler` | стан розкладу (pg_cron або Event Scheduler) |

**Інше**

| Метод | Шлях | Опис |
|---|---|---|
| GET | `/health` | перевірка, що сервер і `app_meta` доступні |

---

## Методи архівації

| Метод | Що робить | PostgreSQL | MySQL |
|---|---|---|---|
| `ttl` | видаляє рядки старші за `days` пакетами, з перевіркою контрольною сумою | так | так |
| `partition` | переносить цілі партиції старші за `days` | `DETACH PARTITION` + `SET SCHEMA archive` | `EXCHANGE PARTITION` з таблицею-архівом |
| `cold_score` | переносить партиції з оцінкою ≥ `threshold`; оцінка = 0.5·вік + 0.3·рідкість + 0.2·розмір | так | так (рідкість по таблиці, див. нижче) |

Відновлення: для `ttl` — один запуск відновлює всі рядки в одній транзакції. Для `partition` і `cold_score` — кожна партиція повертається з перевіркою контрольної суми. Повторне відновлення одного запуску відхиляється.

**Обмеження Cold Score на MySQL:** `performance_schema` рахує читання лише по таблиці, тому фактор рідкості однаковий для всіх партицій. Фактор розміру майже однаковий для малих партицій. Рішення визначається переважно віком. Докладніше: `docs/COLD_SCORE_REPORT.md`.

---

## Вимоги до баз

**PostgreSQL 17**
- розширення `pg_cron`, у `shared_preload_libraries`;
- `cron.database_name` вказує базу, де живе архіватор;
- користувач має право створювати схеми `dbarchive` і `archive`.

**MySQL 8.4**
- `event_scheduler=ON`;
- база `dbarchive` і `archive`, права на них;
- `SELECT` на `performance_schema.table_io_waits_summary_by_table` (для Cold Score). Скрипт `db/mysql/init/00-archiver-grants.sh` видає його для нових контейнерів.

---

## Тести

Тести архіватора працюють на реальних базах і скидають їхні схеми. Для MySQL потрібен окремий сервер, щоб не чіпати демо-дані:

```bash
docker run -d --name db-mysql-test -e MYSQL_ROOT_PASSWORD=test-root -p 3307:3306 mysql:8.4
pnpm run test:archiver
```

Змінні `TEST_MYSQL_PORT` і `TEST_MYSQL_ROOT_PASSWORD` змінюють порт і пароль. PostgreSQL-тести беруть параметри з `.env` і створюють базу `archive_test`.

Інші тести:
- `pnpm test` — модульні тести (шифрування, розбиття SQL-скриптів, health);
- `pnpm run test:e2e` — e2e-тести HTTP.
