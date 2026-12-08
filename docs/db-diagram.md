# Діаграма бази даних

Діаграми написано в Mermaid (`erDiagram`). Вони відображаються на GitHub і в більшості редакторів Markdown. Назви таблиць і колонок відповідають SQL-файлам:
- архіватор: `db/archiver/postgres/*.sql` і `db/archiver/mysql/*.sql`;
- демо-дані: `db/postgres/init/*.sql` і `db/mysql/init/*.sql`;
- застосунок: `apps/backend/src/connections/connections.repository.ts`.

Проєкт працює з трьома логічними групами даних:

1. **`app_meta`** — метадані застосунку: підключення до баз. Лише PostgreSQL.
2. **`dbarchive`** (у MySQL — база `dbarchive`) — політики, журнал запусків, журнал партицій. Архіватор.
3. **Дані, що архівуються**: демо-таблиці в `public` (PostgreSQL) або `archive_demo` (MySQL) і архівні таблиці в схемі `archive` (MySQL — база `archive`).

---

## 1. Метадані застосунку (`app_meta`)

```mermaid
erDiagram
    connections {
        serial id PK
        text name
        text engine "postgres | mysql"
        text host
        int port
        text database
        text username
        text password_enc "AES-256-GCM, base64"
        boolean ssl
        timestamptz created_at
    }
```

Пароль зберігається тільки у вигляді шифротексту. Ключ — змінна `ENCRYPTION_KEY`.

---

## 2. Архіватор (`dbarchive`)

```mermaid
erDiagram
    policy {
        serial id PK
        text name UK
        text source_table "schema.table"
        text date_column
        text_array key_columns
        text method "ttl | partition | cold_score"
        jsonb params "days, max_age_days, threshold"
        int batch_size
        jsonb children "дочірні таблиці (TTL)"
        text target "table | s3"
        text schedule "pg_cron"
        boolean enabled
        timestamptz created_at
    }

    run_log {
        bigserial id PK
        int policy_id FK
        text policy_name
        text method "ttl | partition | cold_score | restore"
        timestamptz started_at
        timestamptz finished_at
        text status "running | success | failed | checksum_mismatch | skipped"
        int batches
        bigint rows_archived
        bigint child_rows_archived
        bigint rows_deleted
        text error
        bigint restored_run_id "для запусків restore"
    }

    partition_log {
        bigint run_id PK
        text partition_name PK
        int policy_id
        text source_table
        text archived_as "archive.<table>__<partition>"
        text bound
        bigint row_count
        text checksum
        timestamptz moved_at
    }

    meta {
        text key PK
        text value
    }

    policy ||--o{ run_log : "policy_id"
    run_log ||--o| run_log : "restored_run_id"
    run_log ||--o{ partition_log : "run_id"
    policy ||--o{ partition_log : "policy_id"
```

Пояснення:
- **`policy`** описує, що і як архівувати. Поле `params` залежить від методу: `{"days": N}` для TTL і Partition, `{"max_age_days": N, "threshold": X}` для Cold Score.
- **`run_log`** містить і запуски архівації, і відновлення. Відновлення має `method = 'restore'` і посилається на відновлений запуск через `restored_run_id`. Повторно відновити той самий запуск не можна.
- **`partition_log`** існує лише для методів Partition і Cold Score. Кожен рядок — одна перенесена партиція з кількістю рядків і контрольною сумою для перевірки під час відновлення.
- **`meta`** містить версію пакета архіватора.

### Відмінності PostgreSQL і MySQL

| Таблиця | PostgreSQL | MySQL |
|---|---|---|
| `policy.schedule` | `text`, вираз розкладу для pg_cron | замість нього `schedule_every`, `schedule_unit`, `next_run_at` |
| `run_log.policy_id` → `policy.id` | зовнішній ключ `ON DELETE SET NULL` | індекс, без зовнішнього ключа |
| `partition_log` | без зовнішніх ключів | без зовнішніх ключів |
| `meta` | `key text PRIMARY KEY` | `` `key` VARCHAR(64) PRIMARY KEY `` |

Зв'язки `run_log → policy` і `partition_log → run_log` логічні в обох СУБД, але в MySQL вони не закріплені зовнішніми ключами.

---

## 3. Демо-дані

### PostgreSQL (`public`)

```mermaid
erDiagram
    orders {
        bigint id PK "частина PK (id, created_at)"
        timestamptz created_at PK "партиціонування RANGE по місяцях"
        int customer_id
        text status
        numeric total_amount
    }

    order_items {
        bigserial id PK
        bigint order_id FK
        timestamptz order_created_at FK
        int product_id
        int quantity
        numeric price
    }

    events {
        bigserial id PK
        int user_id
        text type
        jsonb payload
        timestamptz created_at
    }

    events_monthly {
        bigint id PK "частина PK (id, created_at)"
        timestamptz created_at PK "партиціонування RANGE по місяцях"
        int user_id
        text type
        jsonb payload
    }

    orders ||--o{ order_items : "(id, created_at) → (order_id, order_created_at)"
```

Таблиці `orders` і `events_monthly` партиціоновані по місяцях. Зовнішній ключ `order_items` посилається на обидві колонки ключа `orders`, бо ключ партиціонованої таблиці має містити колонку партиціонування. Таблиця `events` не секціонована і використовується для TTL.

### MySQL (`archive_demo`)

```mermaid
erDiagram
    orders {
        bigint id PK "частина PK (id, created_at)"
        datetime created_at PK "PARTITION BY RANGE COLUMNS"
        int customer_id
        varchar status
        decimal total_amount
    }

    order_items {
        bigint id PK
        bigint order_id
        datetime order_created_at
        int product_id
        int quantity
        decimal price
    }

    events {
        bigint id PK
        int user_id
        varchar type
        json payload
        datetime created_at
    }

    events_monthly {
        bigint id PK "частина PK (id, created_at)"
        datetime created_at PK "PARTITION BY RANGE COLUMNS"
        int user_id
        varchar type
        json payload
    }

    orders ||--o{ order_items : "логічний зв'язок, без FOREIGN KEY"
```

У MySQL демо-схема `order_items` створена без зовнішнього ключа, зв'язок з `orders` лише логічний (через індекс на `order_id, order_created_at`).

---

## 4. Архівні таблиці (`archive`)

Архівна таблиця для TTL має ті самі колонки, що й джерело, плюс два службові поля. Для Partition і Cold Score створюється таблиця на кожну перенесену партицію з назвою `<таблиця>__<партиція>` (MySQL) або `<партиція>` (PostgreSQL).

```mermaid
erDiagram
    archive_table {
        bigint id PK "колонка джерела (приклад)"
        text payload "колонки джерела (приклад)"
        bigint _run_id "run_log.id, яким рядок перенесено"
        timestamptz _archived_at "момент переносу, за замовчуванням now()"
    }

    run_log ||--o{ archive_table : "_run_id"
```

Приклад показує структуру: замість `id` і `payload` у кожній архівній таблиці стоять колонки конкретного джерела.

У PostgreSQL службові поля: `_run_id bigint`, `_archived_at timestamptz NOT NULL DEFAULT now()`.
У MySQL: `_run_id BIGINT NULL`, `_archived_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)`.

Для TTL архівна таблиця одна на джерело (наприклад `archive.events`). Для Partition і Cold Score — по одній таблиці на партицію, як описано вище, а поле `_run_id` не використовується, бо запуск визначається `partition_log`.
