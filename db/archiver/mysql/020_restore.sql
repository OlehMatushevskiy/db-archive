-- Restore: returns the rows moved by one successful run from archive.* to the
-- source tables. The whole run is one transaction: rows are inserted back, the
-- count is verified against the archive, and only then are they removed from
-- the archive. Any error rolls everything back and is re-raised.
--
-- Usage:  CALL dbarchive.restore_run(<run_log id>);
-- The restore is logged as a run_log row with method 'restore'. There, the
-- rows_archived / child_rows_archived columns mean "rows returned to the source".

-- Link from a restore log row to the run whose rows it returned. MySQL has no
-- ADD COLUMN IF NOT EXISTS, so the column is added only when it is missing.
SET @dbarchive_ddl = IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = 'dbarchive' AND TABLE_NAME = 'run_log' AND COLUMN_NAME = 'restored_run_id') = 0,
    'ALTER TABLE dbarchive.run_log ADD COLUMN restored_run_id BIGINT NULL',
    'SELECT 1'
);
PREPARE dbarchive_ddl_stmt FROM @dbarchive_ddl;
EXECUTE dbarchive_ddl_stmt;
DEALLOCATE PREPARE dbarchive_ddl_stmt;

DELIMITER $$

-- Restores the rows of one run for one table (children are handled by the caller).
DROP PROCEDURE IF EXISTS dbarchive.restore_table$$
CREATE PROCEDURE dbarchive.restore_table(IN p_table VARCHAR(129), IN p_run_id BIGINT, OUT p_moved BIGINT)
restore_table_body: BEGIN
    DECLARE v_src TEXT;
    DECLARE v_arc TEXT;
    DECLARE v_cols TEXT;
    DECLARE v_hash TEXT;
    DECLARE v_expected BIGINT DEFAULT 0;

    SET p_moved = 0;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = 'archive' AND TABLE_NAME = SUBSTRING_INDEX(p_table, '.', -1)
    ) THEN
        LEAVE restore_table_body;
    END IF;

    CALL dbarchive.qualify(p_table, v_src);
    CALL dbarchive.archive_name(p_table, v_arc);
    -- Source columns only: the archive also has _run_id and _archived_at.
    CALL dbarchive.column_list(p_table, v_cols, v_hash);

    SET @dbarchive_sql = CONCAT('SELECT COUNT(*) INTO @dbarchive_expected FROM ', v_arc, ' WHERE _run_id = ', p_run_id);
    PREPARE stmt FROM @dbarchive_sql;
    EXECUTE stmt;
    DEALLOCATE PREPARE stmt;
    SET v_expected = @dbarchive_expected;

    IF v_expected = 0 THEN
        LEAVE restore_table_body;
    END IF;

    CALL dbarchive.exec(CONCAT(
        'INSERT INTO ', v_src, ' (', v_cols, ') SELECT ', v_cols, ' FROM ', v_arc,
        ' WHERE _run_id = ', p_run_id
    ));
    IF @dbarchive_rowcount <> v_expected THEN
        SIGNAL SQLSTATE 'DA002' SET MESSAGE_TEXT = 'restore mismatch: archive and inserted row counts differ';
    END IF;

    CALL dbarchive.exec(CONCAT('DELETE FROM ', v_arc, ' WHERE _run_id = ', p_run_id));

    SET p_moved = v_expected;
END$$

DROP PROCEDURE IF EXISTS dbarchive.restore_run$$
CREATE PROCEDURE dbarchive.restore_run(IN p_run_id BIGINT)
proc: BEGIN
    DECLARE v_status VARCHAR(32);
    DECLARE v_policy INT;
    DECLARE v_name VARCHAR(128);
    DECLARE v_method VARCHAR(32);
    DECLARE v_source VARCHAR(129);
    DECLARE v_children JSON;
    DECLARE v_parent BIGINT DEFAULT 0;
    DECLARE v_child BIGINT DEFAULT 0;
    DECLARE v_moved BIGINT DEFAULT 0;
    DECLARE i INT DEFAULT 0;

    DECLARE EXIT HANDLER FOR SQLEXCEPTION
    BEGIN
        ROLLBACK;
        RESIGNAL;
    END;

    IF NOT EXISTS (SELECT 1 FROM dbarchive.run_log WHERE id = p_run_id) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'run not found';
    END IF;

    SELECT status, policy_id INTO v_status, v_policy
    FROM dbarchive.run_log WHERE id = p_run_id;

    IF v_status <> 'success' THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'only successful runs can be restored';
    END IF;

    IF EXISTS (SELECT 1 FROM dbarchive.run_log WHERE restored_run_id = p_run_id) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'this run was already restored';
    END IF;

    IF NOT EXISTS (SELECT 1 FROM dbarchive.policy WHERE id = v_policy) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'the policy of this run no longer exists';
    END IF;

    SELECT name, method, source_table, children INTO v_name, v_method, v_source, v_children
    FROM dbarchive.policy WHERE id = v_policy;

    -- Partition runs: EXCHANGE is DDL and commits by itself, so this path is not
    -- wrapped in the transaction below; restore_partition_run checks before it changes anything.
    IF v_method IN ('partition', 'cold_score') THEN
        CALL dbarchive.restore_partition_run(p_run_id, v_parent);
        INSERT INTO dbarchive.run_log (
            policy_id, policy_name, method, status, finished_at,
            batches, rows_archived, child_rows_archived, restored_run_id
        )
        VALUES (v_policy, v_name, 'restore', 'success', CURRENT_TIMESTAMP(6), 1, v_parent, 0, p_run_id);
        LEAVE proc;
    END IF;

    START TRANSACTION;

    -- Parent first, then children, so foreign keys are satisfied.
    CALL dbarchive.restore_table(v_source, p_run_id, v_parent);

    WHILE i < JSON_LENGTH(v_children) DO
        CALL dbarchive.restore_table(
            JSON_UNQUOTE(JSON_EXTRACT(v_children, CONCAT('$[', i, '].table'))),
            p_run_id, v_moved
        );
        SET v_child = v_child + v_moved;
        SET i = i + 1;
    END WHILE;

    IF v_parent + v_child = 0 THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'nothing to restore for this run (already restored or empty)';
    END IF;

    INSERT INTO dbarchive.run_log (
        policy_id, policy_name, method, status, finished_at,
        batches, rows_archived, child_rows_archived, restored_run_id
    )
    VALUES (v_policy, v_name, 'restore', 'success', CURRENT_TIMESTAMP(6), 1, v_parent, v_child, p_run_id);

    COMMIT;
END$$

DELIMITER ;
