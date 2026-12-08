-- Core of the in-database archiver for MySQL 8. Mirrors db/archiver/postgres/001_core.sql.
-- Differences forced by MySQL:
--   * schemas are databases, so the package lives in `dbarchive` and archives in `archive`;
--   * only procedures are used: stored functions need SUPER or
--     log_bin_trust_function_creators when binary logging is on (default in 8.4 and on RDS);
--   * the checksum is an order-independent sum of row hashes (GROUP_CONCAT truncates).
-- Idempotent: safe to apply again on upgrade.

CREATE DATABASE IF NOT EXISTS dbarchive;
CREATE DATABASE IF NOT EXISTS archive;

CREATE TABLE IF NOT EXISTS dbarchive.meta (
    `key` VARCHAR(64) PRIMARY KEY,
    value VARCHAR(255) NOT NULL
);

INSERT INTO dbarchive.meta (`key`, value) VALUES ('version', '0.1.0') AS new
ON DUPLICATE KEY UPDATE value = new.value;

-- children: [{"table": "demo.order_items",
--             "columns": ["order_id", "order_created_at"],
--             "ref_columns": ["id", "created_at"],
--             "key_columns": ["id"]}]
CREATE TABLE IF NOT EXISTS dbarchive.policy (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(128) NOT NULL UNIQUE,
    source_table VARCHAR(129) NOT NULL,
    date_column VARCHAR(64) NOT NULL,
    key_columns JSON NOT NULL DEFAULT ('["id"]'),
    method VARCHAR(32) NOT NULL,
    params JSON NOT NULL DEFAULT ('{}'),
    batch_size INT NOT NULL DEFAULT 10000,
    children JSON NOT NULL DEFAULT ('[]'),
    target VARCHAR(16) NOT NULL DEFAULT 'table',
    schedule_every INT NULL,
    schedule_unit VARCHAR(16) NULL,
    next_run_at DATETIME NULL,
    enabled BOOLEAN NOT NULL DEFAULT FALSE,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CHECK (batch_size > 0),
    CHECK (target IN ('table', 's3')),
    CHECK (source_table LIKE '%.%')
);

CREATE TABLE IF NOT EXISTS dbarchive.run_log (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    policy_id INT NULL,
    policy_name VARCHAR(128) NOT NULL,
    method VARCHAR(32) NOT NULL,
    started_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    finished_at DATETIME(6) NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'running',
    batches INT NOT NULL DEFAULT 0,
    rows_archived BIGINT NOT NULL DEFAULT 0,
    child_rows_archived BIGINT NOT NULL DEFAULT 0,
    rows_deleted BIGINT NOT NULL DEFAULT 0,
    error TEXT NULL,
    KEY run_log_policy_started_idx (policy_id, started_at),
    CHECK (status IN ('running', 'success', 'failed', 'checksum_mismatch', 'skipped'))
);

DELIMITER $$

-- Helpers

DROP PROCEDURE IF EXISTS dbarchive.qualify$$
CREATE PROCEDURE dbarchive.qualify(IN p_table VARCHAR(129), OUT p_out TEXT)
BEGIN
    SET p_out = CONCAT('`', SUBSTRING_INDEX(p_table, '.', 1), '`.`', SUBSTRING_INDEX(p_table, '.', -1), '`');
END$$

DROP PROCEDURE IF EXISTS dbarchive.archive_name$$
CREATE PROCEDURE dbarchive.archive_name(IN p_table VARCHAR(129), OUT p_out TEXT)
BEGIN
    SET p_out = CONCAT('`archive`.`', SUBSTRING_INDEX(p_table, '.', -1), '`');
END$$

DROP PROCEDURE IF EXISTS dbarchive.ident_list$$
CREATE PROCEDURE dbarchive.ident_list(IN p_columns JSON, OUT p_out TEXT)
BEGIN
    SELECT GROUP_CONCAT(CONCAT('`', c, '`') ORDER BY i SEPARATOR ', ')
    INTO p_out
    FROM JSON_TABLE(p_columns, '$[*]' COLUMNS (i FOR ORDINALITY, c VARCHAR(64) PATH '$')) jt;
END$$

-- Column list of the source table and the matching per-row hash input.
DROP PROCEDURE IF EXISTS dbarchive.column_list$$
CREATE PROCEDURE dbarchive.column_list(IN p_table VARCHAR(129), OUT p_cols TEXT, OUT p_hash TEXT)
BEGIN
    SET SESSION group_concat_max_len = 65535;
    SELECT
        GROUP_CONCAT(CONCAT('`', COLUMN_NAME, '`') ORDER BY ORDINAL_POSITION SEPARATOR ', '),
        GROUP_CONCAT(CONCAT('COALESCE(CAST(`', COLUMN_NAME, '` AS CHAR), ''<null>'')') ORDER BY ORDINAL_POSITION SEPARATOR ', ')
    INTO p_cols, p_hash
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = SUBSTRING_INDEX(p_table, '.', 1)
      AND TABLE_NAME = SUBSTRING_INDEX(p_table, '.', -1);
    IF p_cols IS NULL THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'source table not found';
    END IF;
END$$

-- count:sum of 60-bit row hashes; order-independent and exact (SUM -> DECIMAL).
DROP PROCEDURE IF EXISTS dbarchive.checksum$$
CREATE PROCEDURE dbarchive.checksum(IN p_table TEXT, IN p_hash TEXT, IN p_where TEXT, OUT p_out TEXT)
BEGIN
    SET @dbarchive_sql = CONCAT(
        'SELECT CONCAT(COUNT(*), '':'', COALESCE(SUM(CAST(CONV(LEFT(MD5(CONCAT_WS(''|'', ', p_hash,
        ')), 15), 16, 10) AS UNSIGNED)), 0)) INTO @dbarchive_checksum FROM ', p_table, ' WHERE ', p_where
    );
    PREPARE stmt FROM @dbarchive_sql;
    EXECUTE stmt;
    DEALLOCATE PREPARE stmt;
    SET p_out = @dbarchive_checksum;
END$$

-- ROW_COUNT() after CALL reflects the last statement inside the procedure
-- (DEALLOCATE), so the affected-row count is kept in @dbarchive_rowcount.
DROP PROCEDURE IF EXISTS dbarchive.exec$$
CREATE PROCEDURE dbarchive.exec(IN p_sql TEXT)
BEGIN
    SET @dbarchive_sql = p_sql;
    PREPARE stmt FROM @dbarchive_sql;
    EXECUTE stmt;
    SET @dbarchive_rowcount = ROW_COUNT();
    DEALLOCATE PREPARE stmt;
END$$

-- Archive tables mirror the source columns (no keys, no partitioning) plus the run that moved each row.
DROP PROCEDURE IF EXISTS dbarchive.ensure_archive_table$$
CREATE PROCEDURE dbarchive.ensure_archive_table(IN p_table VARCHAR(129), IN p_key_columns JSON)
BEGIN
    DECLARE v_src TEXT;
    DECLARE v_arc TEXT;
    DECLARE v_keys TEXT;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = 'archive' AND TABLE_NAME = SUBSTRING_INDEX(p_table, '.', -1)
    ) THEN
        CALL dbarchive.qualify(p_table, v_src);
        CALL dbarchive.archive_name(p_table, v_arc);
        CALL dbarchive.ident_list(p_key_columns, v_keys);
        CALL dbarchive.exec(CONCAT('CREATE TABLE ', v_arc, ' AS SELECT * FROM ', v_src, ' WHERE 1 = 0'));
        CALL dbarchive.exec(CONCAT(
            'ALTER TABLE ', v_arc,
            ' ADD COLUMN _run_id BIGINT NULL, ADD COLUMN _archived_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),',
            ' ADD INDEX archive_key_idx (', v_keys, ')'
        ));
    END IF;
END$$

-- Each method lives in its own file as dbarchive.<method>_predicate(policy_id, OUT predicate).
DROP PROCEDURE IF EXISTS dbarchive.selection_predicate$$
CREATE PROCEDURE dbarchive.selection_predicate(IN p_policy_id INT, OUT p_pred TEXT)
BEGIN
    DECLARE v_method VARCHAR(32);
    SELECT method INTO v_method FROM dbarchive.policy WHERE id = p_policy_id;
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.ROUTINES
        WHERE ROUTINE_SCHEMA = 'dbarchive' AND ROUTINE_NAME = CONCAT(v_method, '_predicate')
    ) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'unknown archiving method';
    END IF;
    SET @dbarchive_pred = NULL;
    CALL dbarchive.exec(CONCAT('CALL dbarchive.`', v_method, '_predicate`(', p_policy_id, ', @dbarchive_pred)'));
    SET p_pred = @dbarchive_pred;
END$$

-- Dry-run

DROP PROCEDURE IF EXISTS dbarchive.preview$$
CREATE PROCEDURE dbarchive.preview(IN p_policy_id INT)
preview_body: BEGIN
    DECLARE v_source VARCHAR(129);
    DECLARE v_children JSON;
    DECLARE v_src TEXT;
    DECLARE v_pred TEXT;
    DECLARE v_keys TEXT;
    DECLARE v_child JSON;
    DECLARE v_child_src TEXT;
    DECLARE v_fk TEXT;
    DECLARE v_ref TEXT;
    DECLARE i INT DEFAULT 0;

    SELECT source_table, children INTO v_source, v_children FROM dbarchive.policy WHERE id = p_policy_id;
    IF v_source IS NULL THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'policy not found';
    END IF;

    IF (SELECT method FROM dbarchive.policy WHERE id = p_policy_id) IN ('partition', 'cold_score') THEN
        CALL dbarchive.partition_preview(p_policy_id);
        LEAVE preview_body;
    END IF;

    CALL dbarchive.qualify(v_source, v_src);
    CALL dbarchive.selection_predicate(p_policy_id, v_pred);

    CALL dbarchive.exec(CONCAT('SELECT COUNT(*) INTO @dbarchive_rows FROM ', v_src, ' WHERE ', v_pred));
    SET @dbarchive_child_rows = 0;
    WHILE i < JSON_LENGTH(v_children) DO
        SET v_child = JSON_EXTRACT(v_children, CONCAT('$[', i, ']'));
        CALL dbarchive.qualify(JSON_UNQUOTE(JSON_EXTRACT(v_child, '$.table')), v_child_src);
        CALL dbarchive.ident_list(JSON_EXTRACT(v_child, '$.columns'), v_fk);
        CALL dbarchive.ident_list(JSON_EXTRACT(v_child, '$.ref_columns'), v_ref);
        CALL dbarchive.exec(CONCAT(
            'SELECT @dbarchive_child_rows + COUNT(*) INTO @dbarchive_child_rows FROM ', v_child_src,
            ' WHERE (', v_fk, ') IN (SELECT ', v_ref, ' FROM ', v_src, ' WHERE ', v_pred, ')'
        ));
        SET i = i + 1;
    END WHILE;

    SELECT
        @dbarchive_rows AS rows_to_archive,
        @dbarchive_child_rows AS child_rows_to_archive,
        CAST(@dbarchive_rows * (
            SELECT AVG_ROW_LENGTH FROM information_schema.TABLES
            WHERE TABLE_SCHEMA = SUBSTRING_INDEX(v_source, '.', 1) AND TABLE_NAME = SUBSTRING_INDEX(v_source, '.', -1)
        ) AS UNSIGNED) AS approx_bytes;
END$$

-- One batch: copy parent + children, verify, delete. Must be called inside a
-- transaction; any error leaves it to the caller to roll back.
DROP PROCEDURE IF EXISTS dbarchive.archive_batch$$
CREATE PROCEDURE dbarchive.archive_batch(
    IN p_policy_id INT,
    IN p_run_id BIGINT,
    IN p_pred TEXT,
    OUT o_archived BIGINT,
    OUT o_child_archived BIGINT
)
BEGIN
    DECLARE v_source VARCHAR(129);
    DECLARE v_key_json JSON;
    DECLARE v_batch INT;
    DECLARE v_children JSON;
    DECLARE v_src TEXT;
    DECLARE v_arc TEXT;
    DECLARE v_keys TEXT;
    DECLARE v_cols TEXT;
    DECLARE v_hash TEXT;
    DECLARE v_in_batch TEXT;
    DECLARE v_sum_src TEXT;
    DECLARE v_sum_arc TEXT;
    DECLARE v_child JSON;
    DECLARE v_child_table VARCHAR(129);
    DECLARE v_child_src TEXT;
    DECLARE v_child_arc TEXT;
    DECLARE v_child_cols TEXT;
    DECLARE v_child_hash TEXT;
    DECLARE v_child_pred TEXT;
    DECLARE v_fk TEXT;
    DECLARE v_ref TEXT;
    DECLARE i INT DEFAULT 0;

    SET o_archived = 0;
    SET o_child_archived = 0;

    SELECT source_table, key_columns, batch_size, children
    INTO v_source, v_key_json, v_batch, v_children
    FROM dbarchive.policy WHERE id = p_policy_id;

    CALL dbarchive.qualify(v_source, v_src);
    CALL dbarchive.archive_name(v_source, v_arc);
    CALL dbarchive.ident_list(v_key_json, v_keys);
    CALL dbarchive.column_list(v_source, v_cols, v_hash);

    DROP TEMPORARY TABLE IF EXISTS dbarchive._batch;
    CALL dbarchive.exec(CONCAT(
        'CREATE TEMPORARY TABLE dbarchive._batch AS SELECT ', v_keys, ' FROM ', v_src,
        ' WHERE ', p_pred, ' ORDER BY ', v_keys, ' LIMIT ', v_batch
    ));
    SET v_in_batch = CONCAT('(', v_keys, ') IN (SELECT ', v_keys, ' FROM dbarchive._batch)');

    -- Lock the batch so nothing changes between copy, verification and delete.
    CALL dbarchive.exec(CONCAT('SELECT COUNT(*) FROM ', v_src, ' WHERE ', v_in_batch, ' FOR UPDATE INTO @dbarchive_locked'));
    IF @dbarchive_locked > 0 THEN
        CALL dbarchive.exec(CONCAT(
            'INSERT INTO ', v_arc, ' (', v_cols, ', _run_id) SELECT ', v_cols, ', ', p_run_id,
            ' FROM ', v_src, ' WHERE ', v_in_batch
        ));
        SET o_archived = @dbarchive_rowcount;

        CALL dbarchive.checksum(v_src, v_hash, v_in_batch, v_sum_src);
        CALL dbarchive.checksum(v_arc, v_hash, CONCAT('_run_id = ', p_run_id, ' AND ', v_in_batch), v_sum_arc);
        IF NOT (v_sum_src <=> v_sum_arc) THEN
            SIGNAL SQLSTATE 'DA001' SET MESSAGE_TEXT = 'checksum mismatch for parent table';
        END IF;

        WHILE i < JSON_LENGTH(v_children) DO
            SET v_child = JSON_EXTRACT(v_children, CONCAT('$[', i, ']'));
            SET v_child_table = JSON_UNQUOTE(JSON_EXTRACT(v_child, '$.table'));
            CALL dbarchive.qualify(v_child_table, v_child_src);
            CALL dbarchive.archive_name(v_child_table, v_child_arc);
            CALL dbarchive.column_list(v_child_table, v_child_cols, v_child_hash);
            CALL dbarchive.ident_list(JSON_EXTRACT(v_child, '$.columns'), v_fk);
            CALL dbarchive.ident_list(JSON_EXTRACT(v_child, '$.ref_columns'), v_ref);
            SET v_child_pred = CONCAT('(', v_fk, ') IN (SELECT ', v_ref, ' FROM dbarchive._batch)');

            CALL dbarchive.exec(CONCAT(
                'INSERT INTO ', v_child_arc, ' (', v_child_cols, ', _run_id) SELECT ', v_child_cols, ', ', p_run_id,
                ' FROM ', v_child_src, ' WHERE ', v_child_pred
            ));
            SET o_child_archived = o_child_archived + @dbarchive_rowcount;

            CALL dbarchive.checksum(v_child_src, v_child_hash, v_child_pred, v_sum_src);
            CALL dbarchive.checksum(v_child_arc, v_child_hash, CONCAT('_run_id = ', p_run_id, ' AND ', v_child_pred), v_sum_arc);
            IF NOT (v_sum_src <=> v_sum_arc) THEN
                SIGNAL SQLSTATE 'DA001' SET MESSAGE_TEXT = 'checksum mismatch for child table';
            END IF;

            CALL dbarchive.exec(CONCAT('DELETE FROM ', v_child_src, ' WHERE ', v_child_pred));
            SET i = i + 1;
        END WHILE;

        CALL dbarchive.exec(CONCAT('DELETE FROM ', v_src, ' WHERE ', v_in_batch));
    END IF;

    DROP TEMPORARY TABLE IF EXISTS dbarchive._batch;
END$$

-- The archiving run. One transaction per batch, so a failure loses at most the
-- current batch, which is rolled back as a whole.
DROP PROCEDURE IF EXISTS dbarchive.run_policy$$
CREATE PROCEDURE dbarchive.run_policy(IN p_policy_id INT, IN p_max_batches INT)
proc: BEGIN
    DECLARE v_name VARCHAR(128);
    DECLARE v_method VARCHAR(32);
    DECLARE v_source VARCHAR(129);
    DECLARE v_key_json JSON;
    DECLARE v_children JSON;
    DECLARE v_lock_timeout INT;
    DECLARE v_lock_name VARCHAR(64);
    DECLARE v_run BIGINT;
    DECLARE v_pred TEXT;
    DECLARE v_archived BIGINT;
    DECLARE v_child_archived BIGINT;
    DECLARE v_batches INT DEFAULT 0;
    DECLARE v_err TEXT DEFAULT NULL;
    DECLARE v_state CHAR(5);
    DECLARE i INT DEFAULT 0;

    SELECT name, method, source_table, key_columns, children,
           COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(params, '$.lock_timeout_seconds')) AS UNSIGNED), 5)
    INTO v_name, v_method, v_source, v_key_json, v_children, v_lock_timeout
    FROM dbarchive.policy WHERE id = p_policy_id;
    IF v_name IS NULL THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'policy not found';
    END IF;

    -- Partition policies move whole partitions and have their own procedure.
    IF v_method IN ('partition', 'cold_score') THEN
        CALL dbarchive.run_partition(p_policy_id);
        LEAVE proc;
    END IF;

    SET v_lock_name = CONCAT('dbarchive.policy.', p_policy_id);
    IF GET_LOCK(v_lock_name, 0) = 0 THEN
        INSERT INTO dbarchive.run_log (policy_id, policy_name, method, status, finished_at, error)
        VALUES (p_policy_id, v_name, v_method, 'skipped', CURRENT_TIMESTAMP(6), 'previous run is still in progress');
        LEAVE proc;
    END IF;

    CALL dbarchive.ensure_archive_table(v_source, v_key_json);
    WHILE i < JSON_LENGTH(v_children) DO
        CALL dbarchive.ensure_archive_table(
            JSON_UNQUOTE(JSON_EXTRACT(v_children, CONCAT('$[', i, '].table'))),
            COALESCE(JSON_EXTRACT(v_children, CONCAT('$[', i, '].key_columns')), JSON_ARRAY('id'))
        );
        SET i = i + 1;
    END WHILE;

    INSERT INTO dbarchive.run_log (policy_id, policy_name, method) VALUES (p_policy_id, v_name, v_method);
    SET v_run = LAST_INSERT_ID();
    SET SESSION innodb_lock_wait_timeout = v_lock_timeout;

    batches: BEGIN
        DECLARE CONTINUE HANDLER FOR SQLEXCEPTION
        BEGIN
            GET DIAGNOSTICS CONDITION 1 v_state = RETURNED_SQLSTATE, v_err = MESSAGE_TEXT;
            ROLLBACK;
        END;

        batch_loop: LOOP
            SET v_archived = 0;
            SET v_child_archived = 0;

            CALL dbarchive.selection_predicate(p_policy_id, v_pred);
            IF v_err IS NULL THEN
                START TRANSACTION;
                CALL dbarchive.archive_batch(p_policy_id, v_run, v_pred, v_archived, v_child_archived);
            END IF;

            IF v_err IS NOT NULL THEN
                LEAVE batch_loop;
            END IF;

            IF v_archived = 0 THEN
                COMMIT;
                LEAVE batch_loop;
            END IF;

            SET v_batches = v_batches + 1;
            UPDATE dbarchive.run_log
            SET batches = v_batches,
                rows_archived = rows_archived + v_archived,
                child_rows_archived = child_rows_archived + v_child_archived,
                rows_deleted = rows_deleted + v_archived + v_child_archived
            WHERE id = v_run;
            COMMIT;

            IF p_max_batches IS NOT NULL AND v_batches >= p_max_batches THEN
                LEAVE batch_loop;
            END IF;
        END LOOP;
    END batches;

    DROP TEMPORARY TABLE IF EXISTS dbarchive._batch;
    UPDATE dbarchive.run_log
    SET status = CASE WHEN v_err IS NULL THEN 'success' WHEN v_state = 'DA001' THEN 'checksum_mismatch' ELSE 'failed' END,
        error = v_err,
        finished_at = CURRENT_TIMESTAMP(6)
    WHERE id = v_run;
    DO RELEASE_LOCK(v_lock_name);
END$$

DELIMITER ;
