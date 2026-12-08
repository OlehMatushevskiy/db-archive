-- Partition method: archive whole monthly (or other range) partitions whose upper
-- bound is older than params.days. A partition is detached from the source table
-- and moved to the archive schema; no rows are deleted one by one. Restore attaches
-- the partitions back. A run is all-or-nothing: if any partition fails verification,
-- the partitions already moved in that run are rolled back.

CREATE TABLE IF NOT EXISTS dbarchive.partition_log (
    run_id       bigint NOT NULL,
    policy_id    integer NOT NULL,
    source_table text NOT NULL,
    partition_name text NOT NULL,
    archived_as  text NOT NULL,
    bound        text NOT NULL,
    row_count    bigint NOT NULL,
    checksum     text NOT NULL,
    moved_at     timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (run_id, partition_name)
);

-- Leaf partitions of p_table whose upper bound is at or before now() - p_days.
-- DEFAULT partitions have no upper bound and are never selected.
CREATE OR REPLACE FUNCTION dbarchive.partition_candidates(p_table text, p_days integer)
RETURNS TABLE (child_oid oid, child_name text, child_relname text, bound text, upper_bound timestamptz)
LANGUAGE sql
STABLE
AS $$
    SELECT c.oid,
           quote_ident(n.nspname) || '.' || quote_ident(c.relname),
           c.relname::text,
           pg_get_expr(c.relpartbound, c.oid),
           substring(pg_get_expr(c.relpartbound, c.oid) FROM 'TO \(''([^'']+)''\)')::timestamptz
    FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE i.inhparent = p_table::regclass
      AND c.relpartbound IS NOT NULL
      AND substring(pg_get_expr(c.relpartbound, c.oid) FROM 'TO \(''([^'']+)''\)')::timestamptz
          <= now() - make_interval(days => p_days)
$$;

-- Dry-run predicate: rows that live in the partitions the run would move.
CREATE OR REPLACE FUNCTION dbarchive.partition_predicate(p dbarchive.policy)
RETURNS text
LANGUAGE plpgsql
AS $$
BEGIN
    IF (p.params ->> 'days') IS NULL OR (p.params ->> 'days')::integer < 0 THEN
        RAISE EXCEPTION 'partition policy "%" needs a non-negative params.days', p.name;
    END IF;
    RETURN format(
        'tableoid IN (SELECT child_oid FROM dbarchive.partition_candidates(%L, %s))',
        p.source_table, (p.params ->> 'days')::integer
    );
END;
$$;

-- Cold Score: a partition is archived when its score reaches the threshold.
--   score = 0.5 * age + 0.3 * rarity + 0.2 * size, every factor in [0, 1]
--   age     = days since the partition's upper bound / max_age_days, capped at 1
--   rarity  = 1 / (1 + reads), reads = seq_scan + idx_scan of the partition
--             (cumulative since the statistics were last reset)
--   size    = partition size / size of the largest partition of the table
-- Parameters: params.max_age_days (default 730), params.threshold (default 0.6).
CREATE OR REPLACE FUNCTION dbarchive.cold_score_candidates(p dbarchive.policy)
RETURNS TABLE (child_oid oid, child_name text, child_relname text, bound text, upper_bound timestamptz)
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
    v_max_age numeric := coalesce((p.params ->> 'max_age_days')::numeric, 730);
    v_threshold numeric := coalesce((p.params ->> 'threshold')::numeric, 0.6);
BEGIN
    IF v_max_age <= 0 THEN
        RAISE EXCEPTION 'cold_score policy "%" needs max_age_days > 0', p.name;
    END IF;
    IF v_threshold < 0 OR v_threshold > 1 THEN
        RAISE EXCEPTION 'cold_score policy "%" needs threshold between 0 and 1', p.name;
    END IF;

    RETURN QUERY
    WITH parts AS (
        SELECT c.oid AS oid_c,
               quote_ident(n.nspname) || '.' || quote_ident(c.relname) AS name_c,
               c.relname::text AS rel_c,
               pg_get_expr(c.relpartbound, c.oid) AS bound_c,
               substring(pg_get_expr(c.relpartbound, c.oid) FROM 'TO \(''([^'']+)''\)')::timestamptz AS ub_c,
               coalesce(s.seq_scan, 0) + coalesce(s.idx_scan, 0) AS reads_c,
               pg_relation_size(c.oid) AS bytes_c
        FROM pg_inherits i
        JOIN pg_class c ON c.oid = i.inhrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
        WHERE i.inhparent = p.source_table::regclass
          AND c.relpartbound IS NOT NULL
    ),
    scored AS (
        SELECT d.*,
               least(1, greatest(0, extract(epoch FROM now() - d.ub_c) / 86400 / v_max_age)) AS age_c,
               1.0 / (1 + d.reads_c) AS rarity_c,
               CASE WHEN max(d.bytes_c) OVER () > 0
                    THEN d.bytes_c::numeric / max(d.bytes_c) OVER ()
                    ELSE 0 END AS size_c
        FROM parts d
        WHERE d.ub_c IS NOT NULL
    )
    SELECT s.oid_c, s.name_c, s.rel_c, s.bound_c, s.ub_c
    FROM scored s
    WHERE 0.5 * s.age_c + 0.3 * s.rarity_c + 0.2 * s.size_c >= v_threshold
    ORDER BY s.ub_c;
END;
$$;

-- The partitions a policy selects, whatever its method. Used by runs and dry-runs.
CREATE OR REPLACE FUNCTION dbarchive.partition_selection(p_policy_id integer)
RETURNS TABLE (child_oid oid, child_name text, child_relname text, bound text, upper_bound timestamptz)
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
    p dbarchive.policy;
BEGIN
    SELECT * INTO p FROM dbarchive.policy WHERE id = p_policy_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'policy % not found', p_policy_id;
    END IF;
    IF p.method = 'cold_score' THEN
        RETURN QUERY SELECT * FROM dbarchive.cold_score_candidates(p);
    ELSE
        RETURN QUERY SELECT * FROM dbarchive.partition_candidates(p.source_table, (p.params ->> 'days')::integer);
    END IF;
END;
$$;

-- Dry-run predicate for Cold Score: rows in the partitions that reach the threshold.
CREATE OR REPLACE FUNCTION dbarchive.cold_score_predicate(p dbarchive.policy)
RETURNS text
LANGUAGE sql
STABLE
AS $$
    SELECT format('tableoid IN (SELECT child_oid FROM dbarchive.partition_selection(%s))', p.id)
$$;

-- Moves every candidate partition in one run. Each partition is detached, moved to
-- the archive schema and verified (row count + checksum, before and after the move).
CREATE OR REPLACE PROCEDURE dbarchive.run_partition_policy(p_policy_id integer)
LANGUAGE plpgsql
AS $$
DECLARE
    p dbarchive.policy;
    v_run bigint;
    rec record;
    v_days integer;
    v_parts integer := 0;
    v_moved bigint := 0;
    v_cnt bigint;
    v_sum text;
    v_cnt_after bigint;
    v_sum_after text;
    v_arc text;
    v_err text;
    v_state text;
BEGIN
    SELECT * INTO p FROM dbarchive.policy WHERE id = p_policy_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'policy % not found', p_policy_id;
    END IF;
    IF jsonb_array_length(p.children) > 0 THEN
        RAISE EXCEPTION 'partition policy "%" cannot have child tables yet', p.name;
    END IF;
    IF p.method = 'partition' AND ((p.params ->> 'days') IS NULL OR (p.params ->> 'days')::integer < 0) THEN
        RAISE EXCEPTION 'partition policy "%" needs a non-negative params.days', p.name;
    END IF;

    IF NOT pg_try_advisory_lock(hashtext('dbarchive.run_policy'), p.id) THEN
        INSERT INTO dbarchive.run_log (policy_id, policy_name, method, status, finished_at, error)
        VALUES (p.id, p.name, p.method, 'skipped', clock_timestamp(), 'previous run is still in progress');
        COMMIT;
        RETURN;
    END IF;

    INSERT INTO dbarchive.run_log (policy_id, policy_name, method)
    VALUES (p.id, p.name, p.method)
    RETURNING id INTO v_run;
    COMMIT;

    BEGIN
        FOR rec IN
            SELECT * FROM dbarchive.partition_selection(p.id) ORDER BY upper_bound
        LOOP
            EXECUTE format(
                'SELECT count(*), coalesce(md5(string_agg(t::text, chr(10) ORDER BY t::text)), '''') FROM %s t',
                rec.child_name
            ) INTO v_cnt, v_sum;

            EXECUTE format('ALTER TABLE %s DETACH PARTITION %s', p.source_table, rec.child_name);
            EXECUTE format('ALTER TABLE %s SET SCHEMA archive', rec.child_name);
            v_arc := 'archive.' || quote_ident(rec.child_relname);

            EXECUTE format(
                'SELECT count(*), coalesce(md5(string_agg(t::text, chr(10) ORDER BY t::text)), '''') FROM %s t',
                v_arc
            ) INTO v_cnt_after, v_sum_after;
            IF v_cnt_after <> v_cnt OR v_sum_after <> v_sum THEN
                RAISE EXCEPTION 'checksum mismatch after moving partition %', rec.child_name
                    USING ERRCODE = 'DA001';
            END IF;

            INSERT INTO dbarchive.partition_log
                (run_id, policy_id, source_table, partition_name, archived_as, bound, row_count, checksum)
            VALUES (v_run, p.id, p.source_table, rec.child_relname, v_arc, rec.bound, v_cnt, v_sum);

            v_parts := v_parts + 1;
            v_moved := v_moved + v_cnt;
        END LOOP;
    EXCEPTION WHEN OTHERS THEN
        -- The block is a subtransaction: partitions moved earlier in this run are rolled back too.
        GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_err = MESSAGE_TEXT;
        UPDATE dbarchive.run_log
        SET status = CASE WHEN v_state = 'DA001' THEN 'checksum_mismatch' ELSE 'failed' END,
            error = v_err,
            finished_at = clock_timestamp()
        WHERE id = v_run;
        COMMIT;
        PERFORM pg_advisory_unlock(hashtext('dbarchive.run_policy'), p.id);
        RETURN;
    END;

    UPDATE dbarchive.run_log
    SET status = 'success', batches = v_parts, rows_archived = v_moved,
        rows_deleted = v_moved, finished_at = clock_timestamp()
    WHERE id = v_run;
    COMMIT;
    PERFORM pg_advisory_unlock(hashtext('dbarchive.run_policy'), p.id);
END;
$$;

-- Attaches back every partition moved by one run and verifies each against the
-- row count and checksum stored at archive time. Raises on any mismatch, so the
-- caller's transaction (restore_run) is rolled back.
CREATE OR REPLACE FUNCTION dbarchive.restore_partition_run(p_run_id bigint)
RETURNS bigint
LANGUAGE plpgsql
AS $$
DECLARE
    rec record;
    v_schema text;
    v_moved bigint := 0;
    v_cnt bigint;
    v_sum text;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM dbarchive.partition_log WHERE run_id = p_run_id) THEN
        RAISE EXCEPTION 'nothing to restore for run % (no partitions were moved)', p_run_id;
    END IF;

    FOR rec IN SELECT * FROM dbarchive.partition_log WHERE run_id = p_run_id ORDER BY bound LOOP
        -- Schema of the source table, taken from the catalog rather than the name.
        SELECT n.nspname INTO v_schema
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.oid = rec.source_table::regclass;
        EXECUTE format('ALTER TABLE %s SET SCHEMA %I', rec.archived_as, v_schema);
        EXECUTE format(
            'ALTER TABLE %s ATTACH PARTITION %I.%I %s',
            rec.source_table, v_schema, rec.partition_name, rec.bound
        );
        EXECUTE format(
            'SELECT count(*), coalesce(md5(string_agg(t::text, chr(10) ORDER BY t::text)), '''') FROM %I.%I t',
            v_schema, rec.partition_name
        ) INTO v_cnt, v_sum;
        IF v_cnt <> rec.row_count OR v_sum <> rec.checksum THEN
            RAISE EXCEPTION 'checksum mismatch after restoring partition %', rec.partition_name
                USING ERRCODE = 'DA001';
        END IF;
        v_moved := v_moved + v_cnt;
    END LOOP;
    RETURN v_moved;
END;
$$;
