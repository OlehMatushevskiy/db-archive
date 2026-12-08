-- TTL: archive rows whose date column is older than params.days.
DELIMITER $$

DROP PROCEDURE IF EXISTS dbarchive.ttl_predicate$$
CREATE PROCEDURE dbarchive.ttl_predicate(IN p_policy_id INT, OUT p_pred TEXT)
BEGIN
    DECLARE v_column VARCHAR(64);
    DECLARE v_days INT;

    SELECT date_column, CAST(JSON_UNQUOTE(JSON_EXTRACT(params, '$.days')) AS SIGNED)
    INTO v_column, v_days
    FROM dbarchive.policy WHERE id = p_policy_id;

    IF v_days IS NULL OR v_days < 0 THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'ttl policy needs a non-negative params.days';
    END IF;
    SET p_pred = CONCAT('`', v_column, '` < NOW() - INTERVAL ', v_days, ' DAY');
END$$

DELIMITER ;
