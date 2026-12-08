-- Core of the in-database archiver: policies, run log, archive tables and the
-- batch procedure. Idempotent: safe to apply again on upgrade.

CREATE SCHEMA IF NOT EXISTS dbarchive;
CREATE SCHEMA IF NOT EXISTS archive;

CREATE TABLE IF NOT EXISTS dbarchive.meta (
    key text PRIMARY KEY,
    value text NOT NULL
);

INSERT INTO dbarchive.meta (key, value) VALUES ('version', '0.1.0')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;

-- children: [{"table": "public.order_items",
--             "columns": ["order_id", "order_created_at"],   -- FK columns in the child
--             "ref_columns": ["id", "created_at"],           -- referenced key in the parent
--             "key_columns": ["id"]}]                        -- child's own key
CREATE TABLE IF NOT EXISTS dbarchive.policy (
    id serial PRIMARY KEY,
    name text NOT NULL UNIQUE,
    source_table text NOT NULL,
    date_column text NOT NULL,
    key_columns text[] NOT NULL DEFAULT '{id}',
    method text NOT NULL,
    params jsonb NOT NULL DEFAULT '{}',
    batch_size integer NOT NULL DEFAULT 10000 CHECK (batch_size > 0),
    children jsonb NOT NULL DEFAULT '[]',
    target text NOT NULL DEFAULT 'table' CHECK (target IN ('table', 's3')),
    schedule text,
    enabled boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS dbarchive.run_log (
    id bigserial PRIMARY KEY,
    policy_id integer REFERENCES dbarchive.policy (id) ON DELETE SET NULL,
    policy_name text NOT NULL,
    method text NOT NULL,
    started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    finished_at timestamptz,
    status text NOT NULL DEFAULT 'running'
        CHECK (status IN ('running', 'success', 'failed', 'checksum_mismatch', 'skipped')),
    batches integer NOT NULL DEFAULT 0,
    rows_archived bigint NOT NULL DEFAULT 0,
    child_rows_archived bigint NOT NULL DEFAULT 0,
    rows_deleted bigint NOT NULL DEFAULT 0,
    error text
);

CREATE INDEX IF NOT EXISTS run_log_policy_started_idx ON dbarchive.run_log (policy_id, started_at DESC);

-- Helpers

CREATE OR REPLACE FUNCTION dbarchive.ident_list(p_columns text[], p_prefix text DEFAULT NULL)
RETURNS text
LANGUAGE sql IMMUTABLE
AS $$
    SELECT string_agg(coalesce(quote_ident(p_prefix) || '.', '') || quote_ident(c), ', ' ORDER BY i)
    FROM unnest(p_columns) WITH ORDINALITY AS t (c, i)
$$;

CREATE OR REPLACE FUNCTION dbarchive.column_list(p_table text)
RETURNS text
LANGUAGE sql STABLE
AS $$
    SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum)
    FROM pg_attribute
    WHERE attrelid = p_table::regclass AND attnum > 0 AND NOT attisdropped
$$;

CREATE OR REPLACE FUNCTION dbarchive.archive_table_name(p_table text)
RETURNS text
LANGUAGE sql STABLE
AS $$
    SELECT 'archive.' || quote_ident(relname) FROM pg_class WHERE oid = p_table::regclass
$$;

-- Archive tables mirror the source columns plus the run that moved each row.
CREATE OR REPLACE FUNCTION dbarchive.ensure_archive_table(p_table text, p_key_columns text[])
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
    v_arc text := dbarchive.archive_table_name(p_table);
    v_rel text := (SELECT relname FROM pg_class WHERE oid = p_table::regclass);
BEGIN
    IF to_regclass(v_arc) IS NULL THEN
        EXECUTE format('CREATE TABLE %s (LIKE %s)', v_arc, p_table::regclass);
        EXECUTE format(
            'ALTER TABLE %s ADD COLUMN _run_id bigint, ADD COLUMN _archived_at timestamptz NOT NULL DEFAULT now()',
            v_arc
        );
        EXECUTE format(
            'CREATE INDEX %I ON %s (%s)',
            v_rel || '_archive_key_idx', v_arc, dbarchive.ident_list(p_key_columns)
        );
    END IF;
    RETURN v_arc;
END;
$$;

-- count:md5 over the given columns, ordered by key, for rows matching p_where.
CREATE OR REPLACE FUNCTION dbarchive.checksum(p_table text, p_columns text, p_keys text, p_where text)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
    v_result text;
BEGIN
    EXECUTE format(
        'SELECT count(*) || '':'' || coalesce(md5(string_agg(ROW(%s)::text, '','' ORDER BY %s)), '''') '
        'FROM %s WHERE %s',
        p_columns, p_keys, p_table, p_where
    ) INTO v_result;
    RETURN v_result;
END;
$$;

-- SQL that copies matching rows into the archive and returns (row count,
-- checksum of the rows as written). Taking the checksum from RETURNING keeps
-- verification O(batch) instead of re-reading an ever-growing archive table.
CREATE OR REPLACE FUNCTION dbarchive.copy_with_checksum(p_archive text, p_source text, p_columns text, p_keys text, p_where text)
RETURNS text
LANGUAGE sql IMMUTABLE
AS $$
    SELECT format(
        'WITH ins AS (INSERT INTO %s (%s, _run_id) SELECT %s, $1 FROM %s WHERE %s RETURNING %s) '
        'SELECT count(*), count(*) || '':'' || coalesce(md5(string_agg(ROW(%s)::text, '','' ORDER BY %s)), '''') FROM ins',
        p_archive, p_columns, p_columns, p_source, p_where, p_columns, p_columns, p_keys
    )
$$;

-- Each method lives in its own file as dbarchive.<method>_predicate(policy).
CREATE OR REPLACE FUNCTION dbarchive.selection_predicate(p dbarchive.policy)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
    v_pred text;
BEGIN
    IF to_regprocedure(format('dbarchive.%I_predicate(dbarchive.policy)', p.method)) IS NULL THEN
        RAISE EXCEPTION 'unknown archiving method "%"', p.method;
    END IF;
    EXECUTE format('SELECT dbarchive.%I_predicate($1)', p.method) INTO v_pred USING p;
    RETURN v_pred;
END;
$$;

-- Dry-run

CREATE OR REPLACE FUNCTION dbarchive.preview(p_policy_id integer)
RETURNS TABLE (rows_to_archive bigint, child_rows_to_archive bigint, approx_bytes bigint)
LANGUAGE plpgsql
AS $$
DECLARE
    p dbarchive.policy;
    v_pred text;
    v_keys text;
    c jsonb;
    v_child bigint;
BEGIN
    SELECT * INTO p FROM dbarchive.policy WHERE id = p_policy_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'policy % not found', p_policy_id;
    END IF;

    v_pred := dbarchive.selection_predicate(p);
    v_keys := dbarchive.ident_list(p.key_columns);

    EXECUTE format('SELECT count(*), coalesce(sum(pg_column_size(t.*)), 0) FROM %s t WHERE %s', p.source_table, v_pred)
        INTO rows_to_archive, approx_bytes;

    child_rows_to_archive := 0;
    FOR c IN SELECT * FROM jsonb_array_elements(p.children) LOOP
        EXECUTE format(
            'SELECT count(*) FROM %s WHERE (%s) IN (SELECT %s FROM %s WHERE %s)',
            (c ->> 'table')::regclass,
            dbarchive.ident_list(ARRAY(SELECT jsonb_array_elements_text(c -> 'columns'))),
            dbarchive.ident_list(ARRAY(SELECT jsonb_array_elements_text(c -> 'ref_columns'))),
            p.source_table, v_pred
        ) INTO v_child;
        child_rows_to_archive := child_rows_to_archive + v_child;
    END LOOP;

    RETURN NEXT;
END;
$$;

-- One batch: copy parent + children, verify, delete. Runs inside the caller's
-- transaction; any exception rolls the whole batch back.
CREATE OR REPLACE FUNCTION dbarchive.archive_batch(p dbarchive.policy, p_run_id bigint, p_pred text)
RETURNS TABLE (archived bigint, child_archived bigint)
LANGUAGE plpgsql
AS $$
DECLARE
    v_keys text := dbarchive.ident_list(p.key_columns);
    v_cols text := dbarchive.column_list(p.source_table);
    v_arc text := dbarchive.archive_table_name(p.source_table);
    v_in_batch text;
    v_n bigint;
    c jsonb;
    v_child text;
    v_child_arc text;
    v_child_cols text;
    v_child_keys text;
    v_child_key_arr text[];
    v_child_pred text;
    v_arc_sum text;
BEGIN
    archived := 0;
    child_archived := 0;

    IF to_regclass('pg_temp._dbarchive_batch') IS NOT NULL THEN
        DROP TABLE pg_temp._dbarchive_batch;
    END IF;
    EXECUTE format(
        'CREATE TEMP TABLE _dbarchive_batch ON COMMIT DROP AS SELECT %s FROM %s WHERE %s ORDER BY %s LIMIT %s',
        v_keys, p.source_table, p_pred, v_keys, p.batch_size
    );
    -- Without statistics the planner guesses the batch size and may pick nested loops.
    ANALYZE _dbarchive_batch;
    v_in_batch := format('(%s) IN (SELECT %s FROM _dbarchive_batch)', v_keys, v_keys);

    -- Lock the batch so nothing changes between copy, verification and delete.
    EXECUTE format(
        'SELECT count(*) FROM (SELECT 1 FROM %s s WHERE (%s) IN (SELECT %s FROM _dbarchive_batch) FOR UPDATE OF s) x',
        p.source_table, dbarchive.ident_list(p.key_columns, 's'), v_keys
    ) INTO v_n;
    IF v_n = 0 THEN
        RETURN NEXT;
        RETURN;
    END IF;

    EXECUTE dbarchive.copy_with_checksum(v_arc, p.source_table, v_cols, v_keys, v_in_batch)
        USING p_run_id INTO archived, v_arc_sum;

    IF dbarchive.checksum(p.source_table, v_cols, v_keys, v_in_batch) IS DISTINCT FROM v_arc_sum THEN
        RAISE EXCEPTION USING ERRCODE = 'DA001', MESSAGE = format('checksum mismatch for %s', p.source_table);
    END IF;

    FOR c IN SELECT * FROM jsonb_array_elements(p.children) LOOP
        v_child := (c ->> 'table')::regclass::text;
        v_child_key_arr := coalesce(
            NULLIF(ARRAY(SELECT jsonb_array_elements_text(coalesce(c -> 'key_columns', '[]'))), '{}'),
            '{id}'
        );
        v_child_keys := dbarchive.ident_list(v_child_key_arr);
        v_child_arc := dbarchive.archive_table_name(v_child);
        v_child_cols := dbarchive.column_list(v_child);
        v_child_pred := format(
            '(%s) IN (SELECT %s FROM _dbarchive_batch)',
            dbarchive.ident_list(ARRAY(SELECT jsonb_array_elements_text(c -> 'columns'))),
            dbarchive.ident_list(ARRAY(SELECT jsonb_array_elements_text(c -> 'ref_columns')))
        );

        EXECUTE dbarchive.copy_with_checksum(v_child_arc, v_child, v_child_cols, v_child_keys, v_child_pred)
            USING p_run_id INTO v_n, v_arc_sum;
        child_archived := child_archived + v_n;

        IF dbarchive.checksum(v_child, v_child_cols, v_child_keys, v_child_pred) IS DISTINCT FROM v_arc_sum THEN
            RAISE EXCEPTION USING ERRCODE = 'DA001', MESSAGE = format('checksum mismatch for %s', v_child);
        END IF;

        EXECUTE format('DELETE FROM %s WHERE %s', v_child, v_child_pred);
    END LOOP;

    EXECUTE format('DELETE FROM %s WHERE %s', p.source_table, v_in_batch);
    RETURN NEXT;
END;
$$;

-- The archiving run. Commits after every batch, so a failure loses at most the
-- current batch, which is rolled back as a whole. Must be CALLed outside an
-- explicit transaction (pg_cron does that).
CREATE OR REPLACE PROCEDURE dbarchive.run_policy(p_policy_id integer, p_max_batches integer DEFAULT NULL)
LANGUAGE plpgsql
AS $$
DECLARE
    p dbarchive.policy;
    v_run bigint;
    v_pred text;
    v_archived bigint;
    v_child_archived bigint;
    v_batches integer := 0;
    v_err text;
    v_state text;
BEGIN
    SELECT * INTO p FROM dbarchive.policy WHERE id = p_policy_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'policy % not found', p_policy_id;
    END IF;

    -- Partition policies move whole partitions and have their own procedure.
    IF p.method IN ('partition', 'cold_score') THEN
        CALL dbarchive.run_partition_policy(p.id);
        RETURN;
    END IF;

    IF NOT pg_try_advisory_lock(hashtext('dbarchive.run_policy'), p.id) THEN
        INSERT INTO dbarchive.run_log (policy_id, policy_name, method, status, finished_at, error)
        VALUES (p.id, p.name, p.method, 'skipped', clock_timestamp(), 'previous run is still in progress');
        COMMIT;
        RETURN;
    END IF;

    PERFORM dbarchive.ensure_archive_table(p.source_table, p.key_columns);
    PERFORM dbarchive.ensure_archive_table(
        c ->> 'table',
        coalesce(NULLIF(ARRAY(SELECT jsonb_array_elements_text(coalesce(c -> 'key_columns', '[]'))), '{}'), '{id}')
    )
    FROM jsonb_array_elements(p.children) c;

    INSERT INTO dbarchive.run_log (policy_id, policy_name, method)
    VALUES (p.id, p.name, p.method)
    RETURNING id INTO v_run;
    COMMIT;

    LOOP
        v_err := NULL;
        BEGIN
            PERFORM set_config('lock_timeout', coalesce(p.params ->> 'lock_timeout', '5s'), true);
            v_pred := dbarchive.selection_predicate(p);
            SELECT b.archived, b.child_archived INTO v_archived, v_child_archived
            FROM dbarchive.archive_batch(p, v_run, v_pred) b;
        EXCEPTION WHEN OTHERS THEN
            GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_err = MESSAGE_TEXT;
        END;

        IF v_err IS NOT NULL THEN
            UPDATE dbarchive.run_log
            SET status = CASE WHEN v_state = 'DA001' THEN 'checksum_mismatch' ELSE 'failed' END,
                error = v_err,
                finished_at = clock_timestamp()
            WHERE id = v_run;
            COMMIT;
            PERFORM pg_advisory_unlock(hashtext('dbarchive.run_policy'), p.id);
            RETURN;
        END IF;

        EXIT WHEN v_archived = 0;

        v_batches := v_batches + 1;
        UPDATE dbarchive.run_log
        SET batches = v_batches,
            rows_archived = rows_archived + v_archived,
            child_rows_archived = child_rows_archived + v_child_archived,
            rows_deleted = rows_deleted + v_archived + v_child_archived
        WHERE id = v_run;
        COMMIT;

        EXIT WHEN p_max_batches IS NOT NULL AND v_batches >= p_max_batches;
    END LOOP;

    UPDATE dbarchive.run_log SET status = 'success', finished_at = clock_timestamp() WHERE id = v_run;
    COMMIT;
    PERFORM pg_advisory_unlock(hashtext('dbarchive.run_policy'), p.id);
END;
$$;
