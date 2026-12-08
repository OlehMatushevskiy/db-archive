-- Scheduling through pg_cron. The job lives in cron.job of this database, so
-- archiving keeps running with no external service involved.
CREATE OR REPLACE FUNCTION dbarchive.job_name(p_policy_id integer)
RETURNS text
LANGUAGE sql IMMUTABLE
AS $$
    SELECT 'dbarchive-policy-' || p_policy_id
$$;

CREATE OR REPLACE FUNCTION dbarchive.schedule(p_policy_id integer, p_cron text)
RETURNS bigint
LANGUAGE plpgsql
AS $$
DECLARE
    v_job bigint;
BEGIN
    IF to_regnamespace('cron') IS NULL THEN
        RAISE EXCEPTION 'pg_cron is not installed in this database';
    END IF;

    UPDATE dbarchive.policy SET schedule = p_cron, enabled = true WHERE id = p_policy_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'policy % not found', p_policy_id;
    END IF;

    v_job := cron.schedule(
        dbarchive.job_name(p_policy_id),
        p_cron,
        format('CALL dbarchive.run_policy(%s)', p_policy_id)
    );
    RETURN v_job;
END;
$$;

CREATE OR REPLACE FUNCTION dbarchive.unschedule(p_policy_id integer)
RETURNS boolean
LANGUAGE plpgsql
AS $$
BEGIN
    UPDATE dbarchive.policy SET enabled = false WHERE id = p_policy_id;
    IF to_regnamespace('cron') IS NULL
       OR NOT EXISTS (SELECT 1 FROM cron.job WHERE jobname = dbarchive.job_name(p_policy_id)) THEN
        RETURN false;
    END IF;
    RETURN cron.unschedule(dbarchive.job_name(p_policy_id));
END;
$$;
