-- Demo table for the partition method: a copy of events split into monthly partitions.
-- events itself stays as it is, so the TTL demo is unaffected.

CREATE TABLE IF NOT EXISTS public.events_monthly (
    id         bigint NOT NULL,
    user_id    integer,
    type       text,
    payload    jsonb,
    created_at timestamptz NOT NULL,
    PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);

DO $$
DECLARE
    m date;
BEGIN
    FOR m IN SELECT generate_series(date '2024-01-01', date '2027-01-01', interval '1 month')::date LOOP
        EXECUTE format(
            'CREATE TABLE IF NOT EXISTS public.%I PARTITION OF public.events_monthly FOR VALUES FROM (%L) TO (%L)',
            'events_monthly_' || to_char(m, 'YYYY_MM'), m, (m + interval '1 month')::date
        );
    END LOOP;
END
$$;

-- Copy the rows once; re-running the script does not duplicate them.
INSERT INTO public.events_monthly (id, user_id, type, payload, created_at)
SELECT id, user_id, type, payload, created_at
FROM public.events
WHERE NOT EXISTS (SELECT 1 FROM public.events_monthly);
