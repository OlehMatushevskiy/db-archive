-- Partition method for MySQL: move whole RANGE COLUMNS partitions older than
-- params.days out of the source table with ALTER TABLE ... EXCHANGE PARTITION.
-- The exchanged partition becomes empty in the source, and its rows land in
-- archive.<table>__<partition>: a plain table (no partitioning) with the same
-- columns and indexes. Nothing is copied row by row and nothing is deleted one by one.
--
-- MySQL DDL is not transactional, so a run that fails in the middle exchanges
-- back the partitions it already moved and is marked failed. Restore exchanges
-- every partition back after checking each archived copy against the checksum
-- stored at archive time.
--
-- Requirements of the source table: range partitioned on a DATETIME/DATE column,
-- no foreign keys or triggers on the partitions being moved, and a last partition
-- (for example pmax VALUES LESS THAN MAXVALUE) that is never selected.

CREATE TABLE IF NOT EXISTS dbarchive.partition_log (
    run_id BIGINT NOT NULL,
    policy_id INT NULL,
    source_table VARCHAR(129) NOT NULL,
    partition_name VARCHAR(64) NOT NULL,
    archived_as VARCHAR(192) NOT NULL,
    bound VARCHAR(32) NOT NULL,
    row_count BIGINT NOT NULL,
    checksum VARCHAR(64) NOT NULL,
    moved_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (run_id, partition_name)
);

DELIMITER $$

-- Candidates

-- Fills dbarchive._pcand with the partitions the policy selects, oldest first.
-- Dispatches on the policy method; both variants produce the same table.
DROP PROCEDURE IF EXISTS dbarchive.partition_candidates$$
CREATE PROCEDURE dbarchive.partition_candidates(IN p_policy_id INT)
BEGIN
    DECLARE v_method VARCHAR(32);
    SELECT method INTO v_method FROM dbarchive.policy WHERE id = p_policy_id;
    IF v_method = 'cold_score' THEN
        CALL dbarchive.cold_score_candidates(p_policy_id);
    ELSE
        CALL dbarchive.partition_candidates_by_age(p_policy_id);
    END IF;
END$$

-- Cold Score: a partition is selected when its score reaches the threshold.
--   score = 0.5 * age + 0.3 * rarity + 0.2 * size, every factor in [0, 1]
--   age    = days since the partition's upper bound / max_age_days, capped at 1
--   rarity = 1 / (1 + reads); MySQL keeps read counters per table only, so every
--            partition of a table gets the table's reads since server start
--   size   = partition bytes / bytes of the largest partition of the table
-- Parameters: params.max_age_days (default 730), params.threshold (default 0.6).
DROP PROCEDURE IF EXISTS dbarchive.cold_score_candidates$$
CREATE PROCEDURE dbarchive.cold_score_candidates(IN p_policy_id INT)
BEGIN
    DECLARE v_source VARCHAR(129);
    DECLARE v_params JSON;
    DECLARE v_max_age DOUBLE;
    DECLARE v_threshold DOUBLE;
    DECLARE v_db VARCHAR(64);
    DECLARE v_tbl VARCHAR(64);
    DECLARE v_reads BIGINT DEFAULT 0;
    DECLARE v_max_bytes DOUBLE DEFAULT 0;

    SELECT source_table, params INTO v_source, v_params FROM dbarchive.policy WHERE id = p_policy_id;
    SET v_max_age = COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(v_params, '$.max_age_days')) AS DOUBLE), 730);
    SET v_threshold = COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(v_params, '$.threshold')) AS DOUBLE), 0.6);
    IF v_max_age <= 0 THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'cold_score policy needs max_age_days > 0';
    END IF;
    IF v_threshold < 0 OR v_threshold > 1 THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'cold_score policy needs threshold between 0 and 1';
    END IF;
    SET v_db = SUBSTRING_INDEX(v_source, '.', 1);
    SET v_tbl = SUBSTRING_INDEX(v_source, '.', -1);

    SELECT COALESCE(SUM(COUNT_READ), 0) INTO v_reads
    FROM performance_schema.table_io_waits_summary_by_table
    WHERE OBJECT_SCHEMA = v_db AND OBJECT_NAME = v_tbl;

    DROP TEMPORARY TABLE IF EXISTS dbarchive._pscore;
    CREATE TEMPORARY TABLE dbarchive._pscore (
        part VARCHAR(64) NOT NULL PRIMARY KEY,
        upper_bound DATETIME NOT NULL,
        size_bytes DOUBLE NOT NULL
    );
    INSERT INTO dbarchive._pscore (part, upper_bound, size_bytes)
    SELECT PARTITION_NAME, CAST(TRIM(BOTH '''' FROM PARTITION_DESCRIPTION) AS DATETIME), DATA_LENGTH + INDEX_LENGTH
    FROM information_schema.PARTITIONS
    WHERE TABLE_SCHEMA = v_db
      AND TABLE_NAME = v_tbl
      AND PARTITION_NAME IS NOT NULL
      AND PARTITION_DESCRIPTION <> 'MAXVALUE';

    SELECT COALESCE(MAX(size_bytes), 0) INTO v_max_bytes FROM dbarchive._pscore;

    DROP TEMPORARY TABLE IF EXISTS dbarchive._pcand;
    CREATE TEMPORARY TABLE dbarchive._pcand (
        seq INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        part VARCHAR(64) NOT NULL,
        upper_bound DATETIME NOT NULL
    );
    INSERT INTO dbarchive._pcand (part, upper_bound)
    SELECT part, upper_bound
    FROM (
        SELECT part, upper_bound,
               LEAST(1, GREATEST(0, TIMESTAMPDIFF(SECOND, upper_bound, NOW()) / 86400 / v_max_age)) AS age_n,
               1 / (1 + v_reads) AS rarity_n,
               CASE WHEN v_max_bytes > 0 THEN size_bytes / v_max_bytes ELSE 0 END AS size_n
        FROM dbarchive._pscore
    ) scored
    WHERE 0.5 * age_n + 0.3 * rarity_n + 0.2 * size_n >= v_threshold
    ORDER BY upper_bound;

    DROP TEMPORARY TABLE IF EXISTS dbarchive._pscore;
END$$

-- Partitions whose upper bound is at or before now - params.days, oldest first.
DROP PROCEDURE IF EXISTS dbarchive.partition_candidates_by_age$$
CREATE PROCEDURE dbarchive.partition_candidates_by_age(IN p_policy_id INT)
BEGIN
    DECLARE v_source VARCHAR(129);
    DECLARE v_params JSON;
    DECLARE v_days INT;
    DECLARE v_db VARCHAR(64);
    DECLARE v_tbl VARCHAR(64);

    SELECT source_table, params INTO v_source, v_params FROM dbarchive.policy WHERE id = p_policy_id;
    SET v_days = CAST(JSON_UNQUOTE(JSON_EXTRACT(v_params, '$.days')) AS SIGNED);
    IF v_days IS NULL OR v_days < 0 THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'partition policy needs a non-negative params.days';
    END IF;
    SET v_db = SUBSTRING_INDEX(v_source, '.', 1);
    SET v_tbl = SUBSTRING_INDEX(v_source, '.', -1);

    DROP TEMPORARY TABLE IF EXISTS dbarchive._pcand;
    CREATE TEMPORARY TABLE dbarchive._pcand (
        seq INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        part VARCHAR(64) NOT NULL,
        upper_bound DATETIME NOT NULL
    );
    -- PARTITION_DESCRIPTION is the bound as written in VALUES LESS THAN ('...'), or MAXVALUE.
    INSERT INTO dbarchive._pcand (part, upper_bound)
    SELECT PARTITION_NAME, CAST(TRIM(BOTH '''' FROM PARTITION_DESCRIPTION) AS DATETIME)
    FROM information_schema.PARTITIONS
    WHERE TABLE_SCHEMA = v_db
      AND TABLE_NAME = v_tbl
      AND PARTITION_NAME IS NOT NULL
      AND PARTITION_DESCRIPTION <> 'MAXVALUE'
      AND CAST(TRIM(BOTH '''' FROM PARTITION_DESCRIPTION) AS DATETIME) <= NOW() - INTERVAL v_days DAY
    ORDER BY PARTITION_ORDINAL_POSITION;
END$$

-- Dry-run

-- Same output columns as dbarchive.preview; child tables are not supported here.
DROP PROCEDURE IF EXISTS dbarchive.partition_preview$$
CREATE PROCEDURE dbarchive.partition_preview(IN p_policy_id INT)
BEGIN
    DECLARE v_source VARCHAR(129);
    DECLARE v_qsrc TEXT;
    DECLARE v_list TEXT;
    DECLARE v_bytes BIGINT DEFAULT 0;

    SET SESSION group_concat_max_len = 65535;
    SELECT source_table INTO v_source FROM dbarchive.policy WHERE id = p_policy_id;
    CALL dbarchive.partition_candidates(p_policy_id);
    CALL dbarchive.qualify(v_source, v_qsrc);

    SELECT GROUP_CONCAT(CONCAT('`', part, '`') SEPARATOR ', ') INTO v_list FROM dbarchive._pcand;
    SET @dbarchive_rows = 0;
    IF v_list IS NOT NULL THEN
        CALL dbarchive.exec(CONCAT('SELECT COUNT(*) INTO @dbarchive_rows FROM ', v_qsrc, ' PARTITION (', v_list, ')'));
        SELECT COALESCE(SUM(p.DATA_LENGTH), 0) INTO v_bytes
        FROM information_schema.PARTITIONS p
        JOIN dbarchive._pcand c ON c.part = p.PARTITION_NAME
        WHERE p.TABLE_SCHEMA = SUBSTRING_INDEX(v_source, '.', 1)
          AND p.TABLE_NAME = SUBSTRING_INDEX(v_source, '.', -1);
    END IF;

    SELECT @dbarchive_rows AS rows_to_archive, 0 AS child_rows_to_archive, v_bytes AS approx_bytes;
END$$

-- Undo

-- Exchanges back every partition the given run logged, newest first, and drops
-- the archive copies. Used when a run fails half way.
DROP PROCEDURE IF EXISTS dbarchive.undo_partition_run$$
CREATE PROCEDURE dbarchive.undo_partition_run(IN p_run_id BIGINT)
BEGIN
    DECLARE v_source VARCHAR(129);
    DECLARE v_part VARCHAR(64);
    DECLARE v_arc VARCHAR(192);
    DECLARE v_qsrc TEXT;
    DECLARE v_qarc TEXT;

    WHILE EXISTS (SELECT 1 FROM dbarchive.partition_log WHERE run_id = p_run_id) DO
        SELECT source_table, partition_name, archived_as INTO v_source, v_part, v_arc
        FROM dbarchive.partition_log
        WHERE run_id = p_run_id
        ORDER BY partition_name DESC
        LIMIT 1;

        CALL dbarchive.qualify(v_source, v_qsrc);
        SET v_qarc = CONCAT('`archive`.`', SUBSTRING_INDEX(v_arc, '.', -1), '`');
        CALL dbarchive.exec(CONCAT('ALTER TABLE ', v_qsrc, ' EXCHANGE PARTITION `', v_part, '` WITH TABLE ', v_qarc));
        CALL dbarchive.exec(CONCAT('DROP TABLE ', v_qarc));
        DELETE FROM dbarchive.partition_log WHERE run_id = p_run_id AND partition_name = v_part;
    END WHILE;
END$$

-- Run

DROP PROCEDURE IF EXISTS dbarchive.run_partition$$
CREATE PROCEDURE dbarchive.run_partition(IN p_policy_id INT)
proc: BEGIN
    DECLARE v_name VARCHAR(128);
    DECLARE v_method VARCHAR(32);
    DECLARE v_source VARCHAR(129);
    DECLARE v_children JSON;
    DECLARE v_lock_name VARCHAR(64);
    DECLARE v_run BIGINT;
    DECLARE v_qsrc TEXT;
    DECLARE v_hash TEXT;
    DECLARE v_cols TEXT;
    DECLARE v_tbl VARCHAR(64);
    DECLARE v_part VARCHAR(64);
    DECLARE v_upper DATETIME;
    DECLARE v_arc_name VARCHAR(192);
    DECLARE v_arc_exists INT DEFAULT 0;
    DECLARE v_arc TEXT;
    DECLARE v_proto TEXT;
    DECLARE v_sum_before VARCHAR(64);
    DECLARE v_sum_after VARCHAR(64);
    DECLARE v_i INT DEFAULT 1;
    DECLARE v_n INT DEFAULT 0;
    DECLARE v_parts INT DEFAULT 0;
    DECLARE v_moved BIGINT DEFAULT 0;
    DECLARE v_err TEXT DEFAULT NULL;
    DECLARE v_state CHAR(5);

    SELECT name, method, source_table, children INTO v_name, v_method, v_source, v_children
    FROM dbarchive.policy WHERE id = p_policy_id;
    IF v_name IS NULL THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'policy not found';
    END IF;
    IF JSON_LENGTH(v_children) > 0 THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'partition policy cannot have child tables yet';
    END IF;

    SET v_lock_name = CONCAT('dbarchive.policy.', p_policy_id);
    IF GET_LOCK(v_lock_name, 0) = 0 THEN
        INSERT INTO dbarchive.run_log (policy_id, policy_name, method, status, finished_at, error)
        VALUES (p_policy_id, v_name, v_method, 'skipped', CURRENT_TIMESTAMP(6), 'previous run is still in progress');
        LEAVE proc;
    END IF;

    INSERT INTO dbarchive.run_log (policy_id, policy_name, method) VALUES (p_policy_id, v_name, v_method);
    SET v_run = LAST_INSERT_ID();

    CALL dbarchive.partition_candidates(p_policy_id);
    CALL dbarchive.qualify(v_source, v_qsrc);
    CALL dbarchive.column_list(v_source, v_cols, v_hash);
    SET v_tbl = SUBSTRING_INDEX(v_source, '.', -1);
    SET v_proto = CONCAT('`archive`.`_pproto_', v_tbl, '`');
    SELECT COUNT(*) INTO v_n FROM dbarchive._pcand;

    moves: BEGIN
        DECLARE EXIT HANDLER FOR SQLEXCEPTION
        BEGIN
            GET DIAGNOSTICS CONDITION 1 v_state = RETURNED_SQLSTATE, v_err = MESSAGE_TEXT;
        END;

        -- Building a copy of a partitioned table is slow (about 0.4 s per partition in
        -- MySQL 8.4), so the non-partitioned prototype is built once per run and each
        -- archive table is created from it (about 15 ms). Same columns and indexes either way.
        CALL dbarchive.exec(CONCAT('DROP TABLE IF EXISTS ', v_proto));
        CALL dbarchive.exec(CONCAT('CREATE TABLE ', v_proto, ' LIKE ', v_qsrc));
        CALL dbarchive.exec(CONCAT('ALTER TABLE ', v_proto, ' REMOVE PARTITIONING'));

        loop_parts: WHILE v_i <= v_n DO
            SELECT part, upper_bound INTO v_part, v_upper FROM dbarchive._pcand WHERE seq = v_i;
            SET v_arc_name = CONCAT(v_tbl, '__', v_part);
            SET v_arc = CONCAT('`archive`.`', v_arc_name, '`');

            CALL dbarchive.checksum(CONCAT(v_qsrc, ' PARTITION (`', v_part, '`)'), v_hash, '1 = 1', v_sum_before);

            -- Moved by an earlier run: the archive table exists and the partition is empty now.
            -- Skip it; a non-empty partition with an existing archive table still fails below.
            SELECT COUNT(*) INTO v_arc_exists FROM information_schema.TABLES
            WHERE TABLE_SCHEMA = 'archive' AND TABLE_NAME = v_arc_name;
            IF v_arc_exists > 0 AND CAST(SUBSTRING_INDEX(v_sum_before, ':', 1) AS UNSIGNED) = 0 THEN
                SET v_i = v_i + 1;
                ITERATE loop_parts;
            END IF;

            CALL dbarchive.exec(CONCAT('CREATE TABLE ', v_arc, ' LIKE ', v_proto));
            CALL dbarchive.exec(CONCAT('ALTER TABLE ', v_qsrc, ' EXCHANGE PARTITION `', v_part, '` WITH TABLE ', v_arc));

            -- Logged right after the exchange, so an undo always knows about it.
            INSERT INTO dbarchive.partition_log
                (run_id, policy_id, source_table, partition_name, archived_as, bound, row_count, checksum)
            VALUES (
                v_run, p_policy_id, v_source, v_part, CONCAT('archive.', v_arc_name),
                DATE_FORMAT(v_upper, '%Y-%m-%d %H:%i:%s'),
                CAST(SUBSTRING_INDEX(v_sum_before, ':', 1) AS UNSIGNED), v_sum_before
            );

            CALL dbarchive.checksum(v_arc, v_hash, '1 = 1', v_sum_after);
            IF NOT (v_sum_before <=> v_sum_after) THEN
                SIGNAL SQLSTATE 'DA001' SET MESSAGE_TEXT = 'checksum mismatch after moving partition';
            END IF;

            SET v_moved = v_moved + CAST(SUBSTRING_INDEX(v_sum_before, ':', 1) AS UNSIGNED);
            SET v_parts = v_parts + 1;
            SET v_i = v_i + 1;
        END WHILE loop_parts;
    END moves;

    CALL dbarchive.exec(CONCAT('DROP TABLE IF EXISTS ', v_proto));

    IF v_err IS NOT NULL THEN
        CALL dbarchive.undo_partition_run(v_run);
        UPDATE dbarchive.run_log
        SET status = CASE WHEN v_state = 'DA001' THEN 'checksum_mismatch' ELSE 'failed' END,
            error = v_err,
            finished_at = CURRENT_TIMESTAMP(6)
        WHERE id = v_run;
    ELSE
        UPDATE dbarchive.run_log
        SET status = 'success', batches = v_parts, rows_archived = v_moved,
            rows_deleted = v_moved, finished_at = CURRENT_TIMESTAMP(6)
        WHERE id = v_run;
    END IF;

    DO RELEASE_LOCK(v_lock_name);
END$$

-- Restore

-- Two passes. Pass 1 checks every archived copy against the checksum stored at
-- archive time and changes nothing if any of them differs. Pass 2 exchanges each
-- partition back and checks it again.
DROP PROCEDURE IF EXISTS dbarchive.restore_partition_run$$
CREATE PROCEDURE dbarchive.restore_partition_run(IN p_run_id BIGINT, OUT p_moved BIGINT)
BEGIN
    DECLARE v_source VARCHAR(129);
    DECLARE v_part VARCHAR(64);
    DECLARE v_arc VARCHAR(192);
    DECLARE v_sum VARCHAR(64);
    DECLARE v_now VARCHAR(64);
    DECLARE v_hash TEXT;
    DECLARE v_cols TEXT;
    DECLARE v_qsrc TEXT;
    DECLARE v_qarc TEXT;
    DECLARE v_n INT DEFAULT 0;
    DECLARE v_i INT DEFAULT 0;
    DECLARE v_msg VARCHAR(255);

    SET p_moved = 0;
    SELECT COUNT(*) INTO v_n FROM dbarchive.partition_log WHERE run_id = p_run_id;
    IF v_n = 0 THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'nothing to restore for this run (no partitions were moved)';
    END IF;

    WHILE v_i < v_n DO
        SELECT source_table, partition_name, archived_as, checksum
        INTO v_source, v_part, v_arc, v_sum
        FROM dbarchive.partition_log
        WHERE run_id = p_run_id
        ORDER BY partition_name
        LIMIT v_i, 1;

        CALL dbarchive.qualify(v_source, v_qsrc);
        SET v_qarc = CONCAT('`archive`.`', SUBSTRING_INDEX(v_arc, '.', -1), '`');
        CALL dbarchive.column_list(v_source, v_cols, v_hash);
        CALL dbarchive.checksum(v_qarc, v_hash, '1 = 1', v_now);
        IF NOT (v_now <=> v_sum) THEN
            SET v_msg = CONCAT('archived copy of partition ', v_part, ' changed; nothing restored');
            SIGNAL SQLSTATE 'DA001' SET MESSAGE_TEXT = v_msg;
        END IF;
        SET v_i = v_i + 1;
    END WHILE;

    SET v_i = 0;
    WHILE v_i < v_n DO
        SELECT source_table, partition_name, archived_as, checksum
        INTO v_source, v_part, v_arc, v_sum
        FROM dbarchive.partition_log
        WHERE run_id = p_run_id
        ORDER BY partition_name
        LIMIT v_i, 1;

        CALL dbarchive.qualify(v_source, v_qsrc);
        SET v_qarc = CONCAT('`archive`.`', SUBSTRING_INDEX(v_arc, '.', -1), '`');
        CALL dbarchive.column_list(v_source, v_cols, v_hash);

        CALL dbarchive.exec(CONCAT('ALTER TABLE ', v_qsrc, ' EXCHANGE PARTITION `', v_part, '` WITH TABLE ', v_qarc));
        CALL dbarchive.checksum(CONCAT(v_qsrc, ' PARTITION (`', v_part, '`)'), v_hash, '1 = 1', v_now);
        IF NOT (v_now <=> v_sum) THEN
            SET v_msg = CONCAT('restored partition ', v_part, ' does not match its checksum');
            SIGNAL SQLSTATE 'DA001' SET MESSAGE_TEXT = v_msg;
        END IF;
        CALL dbarchive.exec(CONCAT('DROP TABLE ', v_qarc));

        SET p_moved = p_moved + CAST(SUBSTRING_INDEX(v_sum, ':', 1) AS UNSIGNED);
        SET v_i = v_i + 1;
    END WHILE;
END$$

DELIMITER ;
