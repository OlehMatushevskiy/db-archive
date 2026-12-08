-- Restore: returns the rows moved by one successful run from archive.* to the
-- source tables. Everything happens in one transaction: rows are inserted back,
-- the count is verified against the archive, and only then removed from the
-- archive. Any mismatch (for example a row with the same key already exists in
-- the source) raises an error and rolls everything back.
--
-- Usage:  SELECT dbarchive.restore_run(<run_log id>);
-- The restore is logged as a run_log row with method 'restore'. There, the
-- rows_archived / child_rows_archived columns mean "rows returned to the source".

-- Link from a restore log row to the run whose rows it returned. Lets the panel
-- hide the Restore button for runs that are already restored.
ALTER TABLE dbarchive.run_log ADD COLUMN IF NOT EXISTS restored_run_id bigint;

-- Restores the rows of one run for one table (no children logic here).
CREATE OR REPLACE FUNCTION dbarchive.restore_table(p_table text, p_run_id bigint)
RETURNS bigint
LANGUAGE plpgsql
AS $$
DECLARE
    v_arc      text := dbarchive.archive_table_name(p_table);
    v_cols     text := dbarchive.column_list(p_table);
    v_expected bigint;
    v_moved    bigint;
BEGIN
    IF to_regclass(v_arc) IS NULL THEN
        RETURN 0;
    END IF;

    EXECUTE format('SELECT count(*) FROM %s WHERE _run_id = $1', v_arc)
        INTO v_expected USING p_run_id;
    IF v_expected = 0 THEN
        RETURN 0;
    END IF;

    -- Only the source columns: the archive also has _run_id and _archived_at.
    EXECUTE format(
        'INSERT INTO %s (%s) SELECT %s FROM %s WHERE _run_id = $1',
        p_table, v_cols, v_cols, v_arc
    ) USING p_run_id;
    GET DIAGNOSTICS v_moved = ROW_COUNT;

    IF v_moved <> v_expected THEN
        RAISE EXCEPTION 'restore of % failed: archive has %, inserted %',
            p_table, v_expected, v_moved;
    END IF;

    EXECUTE format('DELETE FROM %s WHERE _run_id = $1', v_arc) USING p_run_id;
    RETURN v_moved;
END;
$$;

CREATE OR REPLACE FUNCTION dbarchive.restore_run(p_run_id bigint)
RETURNS bigint
LANGUAGE plpgsql
AS $$
DECLARE
    r          dbarchive.run_log;
    p          dbarchive.policy;
    c          jsonb;
    v_parent   bigint;
    v_child    bigint := 0;
    v_new_run  bigint;
BEGIN
    SELECT * INTO r FROM dbarchive.run_log WHERE id = p_run_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'run % not found', p_run_id;
    END IF;
    IF r.status <> 'success' THEN
        RAISE EXCEPTION 'run % has status %; only successful runs can be restored',
            p_run_id, r.status;
    END IF;

    IF EXISTS (SELECT 1 FROM dbarchive.run_log WHERE restored_run_id = p_run_id) THEN
        RAISE EXCEPTION 'run % was already restored', p_run_id;
    END IF;

    SELECT * INTO p FROM dbarchive.policy WHERE id = r.policy_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'the policy of run % no longer exists', p_run_id;
    END IF;

    IF p.method IN ('partition', 'cold_score') THEN
        -- Partition runs: attach the moved partitions back (raises if none, or on mismatch).
        v_parent := dbarchive.restore_partition_run(p_run_id);
    ELSE
        -- Parent first, then children, so foreign keys are satisfied.
        v_parent := dbarchive.restore_table(p.source_table, p_run_id);
        FOR c IN SELECT * FROM jsonb_array_elements(p.children) LOOP
            v_child := v_child + dbarchive.restore_table(c ->> 'table', p_run_id);
        END LOOP;

        IF v_parent + v_child = 0 THEN
            RAISE EXCEPTION 'nothing to restore for run % (already restored or empty)', p_run_id;
        END IF;
    END IF;

    INSERT INTO dbarchive.run_log (
        policy_id, policy_name, method, status, finished_at,
        batches, rows_archived, child_rows_archived, restored_run_id
    )
    VALUES (
        p.id, p.name, 'restore', 'success', clock_timestamp(),
        1, v_parent, v_child, p_run_id
    )
    RETURNING id INTO v_new_run;

    RETURN v_new_run;
END;
$$;
