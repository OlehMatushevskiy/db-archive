-- Scheduling through the MySQL Event Scheduler (needs event_scheduler=ON).
-- CREATE EVENT cannot be issued from a stored procedure with a dynamic name or
-- schedule, so instead of one event per policy there is a single static event
-- that runs every 10 seconds and starts the policies that are due. Changing a
-- schedule is then just an UPDATE of dbarchive.policy.
DELIMITER $$

DROP PROCEDURE IF EXISTS dbarchive.schedule$$
CREATE PROCEDURE dbarchive.schedule(IN p_policy_id INT, IN p_every INT, IN p_unit VARCHAR(16))
BEGIN
    IF p_every IS NULL OR p_every <= 0 OR UPPER(p_unit) NOT IN ('SECOND', 'MINUTE', 'HOUR', 'DAY', 'WEEK', 'MONTH') THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'schedule needs a positive interval and unit SECOND|MINUTE|HOUR|DAY|WEEK|MONTH';
    END IF;
    UPDATE dbarchive.policy
    SET schedule_every = p_every, schedule_unit = UPPER(p_unit), next_run_at = NOW(), enabled = TRUE
    WHERE id = p_policy_id;
    IF ROW_COUNT() = 0 THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'policy not found';
    END IF;
END$$

DROP PROCEDURE IF EXISTS dbarchive.unschedule$$
CREATE PROCEDURE dbarchive.unschedule(IN p_policy_id INT)
BEGIN
    UPDATE dbarchive.policy SET enabled = FALSE, next_run_at = NULL WHERE id = p_policy_id;
END$$

DROP PROCEDURE IF EXISTS dbarchive.tick$$
CREATE PROCEDURE dbarchive.tick()
BEGIN
    DECLARE v_id INT;
    DECLARE v_done BOOLEAN DEFAULT FALSE;
    -- A policy whose setup fails (e.g. dropped table) must not block the others.
    DECLARE CONTINUE HANDLER FOR SQLEXCEPTION BEGIN END;

    WHILE NOT v_done DO
        SET v_id = NULL;
        SELECT id INTO v_id FROM dbarchive.policy
        WHERE enabled AND next_run_at <= NOW()
        ORDER BY next_run_at, id LIMIT 1;

        IF v_id IS NULL THEN
            SET v_done = TRUE;
        ELSE
            UPDATE dbarchive.policy
            SET next_run_at = CASE schedule_unit
                WHEN 'SECOND' THEN NOW() + INTERVAL schedule_every SECOND
                WHEN 'MINUTE' THEN NOW() + INTERVAL schedule_every MINUTE
                WHEN 'HOUR' THEN NOW() + INTERVAL schedule_every HOUR
                WHEN 'DAY' THEN NOW() + INTERVAL schedule_every DAY
                WHEN 'WEEK' THEN NOW() + INTERVAL schedule_every WEEK
                WHEN 'MONTH' THEN NOW() + INTERVAL schedule_every MONTH
            END
            WHERE id = v_id;
            CALL dbarchive.run_policy(v_id, NULL);
        END IF;
    END WHILE;
END$$

DELIMITER ;

DROP EVENT IF EXISTS dbarchive.scheduler_tick;
CREATE EVENT dbarchive.scheduler_tick
    ON SCHEDULE EVERY 10 SECOND
    DO CALL dbarchive.tick();
