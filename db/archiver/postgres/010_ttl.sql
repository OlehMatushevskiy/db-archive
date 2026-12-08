-- TTL: archive rows whose date column is older than params.days.
CREATE OR REPLACE FUNCTION dbarchive.ttl_predicate(p dbarchive.policy)
RETURNS text
LANGUAGE plpgsql
AS $$
BEGIN
    IF (p.params ->> 'days') IS NULL OR (p.params ->> 'days')::integer < 0 THEN
        RAISE EXCEPTION 'ttl policy "%" needs a non-negative params.days', p.name;
    END IF;
    RETURN format('%I < now() - make_interval(days => %s)', p.date_column, (p.params ->> 'days')::integer);
END;
$$;
