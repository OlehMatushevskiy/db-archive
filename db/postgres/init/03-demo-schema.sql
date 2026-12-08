-- Recreates the demo tables and fills them with reproducible synthetic data.
-- orders is partitioned by month so whole partitions can be archived; order_items
-- references it by (id, created_at) because an FK to a partitioned table must
-- include the partition key.
CREATE OR REPLACE PROCEDURE public.generate_demo_data(
    p_orders integer DEFAULT 100000,
    p_days integer DEFAULT 730,
    p_seed double precision DEFAULT 0.42
)
LANGUAGE plpgsql
AS $$
DECLARE
    m date;
BEGIN
    DROP TABLE IF EXISTS order_items, orders, events CASCADE;

    CREATE TABLE orders (
        id bigserial,
        customer_id integer NOT NULL,
        status text NOT NULL,
        total_amount numeric(10, 2) NOT NULL,
        created_at timestamptz NOT NULL,
        PRIMARY KEY (id, created_at)
    ) PARTITION BY RANGE (created_at);

    FOR m IN
        SELECT generate_series(
            date_trunc('month', now() - make_interval(days => p_days)),
            date_trunc('month', now()) + interval '3 months',
            interval '1 month'
        )::date
    LOOP
        EXECUTE format(
            'CREATE TABLE %I PARTITION OF orders FOR VALUES FROM (%L) TO (%L)',
            'orders_' || to_char(m, 'YYYY_MM'),
            m,
            (m + interval '1 month')::date
        );
    END LOOP;

    CREATE TABLE order_items (
        id bigserial PRIMARY KEY,
        order_id bigint NOT NULL,
        order_created_at timestamptz NOT NULL,
        product_id integer NOT NULL,
        quantity integer NOT NULL,
        price numeric(10, 2) NOT NULL,
        FOREIGN KEY (order_id, order_created_at) REFERENCES orders (id, created_at)
    );

    CREATE TABLE events (
        id bigserial PRIMARY KEY,
        user_id integer NOT NULL,
        type text NOT NULL,
        payload jsonb NOT NULL,
        created_at timestamptz NOT NULL
    );

    PERFORM setseed(p_seed);

    INSERT INTO orders (customer_id, status, total_amount, created_at)
    SELECT
        (random() * 9999 + 1)::int,
        (ARRAY['new', 'paid', 'shipped', 'cancelled'])[floor(random() * 4 + 1)::int],
        round((random() * 990 + 10)::numeric, 2),
        now() - random() * make_interval(days => p_days)
    FROM generate_series(1, p_orders);

    INSERT INTO order_items (order_id, order_created_at, product_id, quantity, price)
    SELECT
        o.id,
        o.created_at,
        (random() * 999 + 1)::int,
        (random() * 4 + 1)::int,
        round((random() * 490 + 10)::numeric, 2)
    FROM orders o, generate_series(1, 1 + (o.id % 3)::int);

    INSERT INTO events (user_id, type, payload, created_at)
    SELECT
        (random() * 9999 + 1)::int,
        (ARRAY['login', 'view', 'click', 'purchase'])[floor(random() * 4 + 1)::int],
        jsonb_build_object('source', 'demo', 'value', (random() * 100)::int),
        now() - random() * make_interval(days => p_days)
    FROM generate_series(1, p_orders * 2);

    CREATE INDEX idx_orders_created_at ON orders (created_at);
    CREATE INDEX idx_order_items_order ON order_items (order_id, order_created_at);
    CREATE INDEX idx_events_created_at ON events (created_at);

    ANALYZE orders, order_items, events;
END;
$$;
