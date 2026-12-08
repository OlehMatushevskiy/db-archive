-- Recreates the demo tables and fills them with reproducible synthetic data.
-- Mirrors db/postgres/init/03-demo-schema.sql. Differences forced by MySQL:
--   * partitioned InnoDB tables cannot have foreign keys, so order_items only
--     references orders logically;
--   * RAND(seed) is repeatable only with a literal seed, so data-filling
--     statements are built as text with the seeds inlined.
DELIMITER $$

CREATE PROCEDURE generate_demo_data(
    IN p_orders INT,
    IN p_days INT,
    IN p_seed INT
)
BEGIN
    DECLARE v_month DATE;
    DECLARE v_last DATE;
    DECLARE v_parts TEXT DEFAULT '';
    DECLARE v_total INT;
    DECLARE v_done INT;
    DECLARE v_chunk INT;
    DECLARE v_seed BIGINT;

    DROP TABLE IF EXISTS order_items, orders, events;

    SET v_month = DATE_FORMAT(NOW() - INTERVAL p_days DAY, '%Y-%m-01');
    SET v_last = DATE_FORMAT(NOW(), '%Y-%m-01') + INTERVAL 3 MONTH;
    WHILE v_month <= v_last DO
        SET v_parts = CONCAT(
            v_parts,
            'PARTITION p', DATE_FORMAT(v_month, '%Y_%m'),
            ' VALUES LESS THAN (''', v_month + INTERVAL 1 MONTH, '''), '
        );
        SET v_month = v_month + INTERVAL 1 MONTH;
    END WHILE;

    SET @ddl = CONCAT(
        'CREATE TABLE orders (',
        '  id BIGINT NOT NULL AUTO_INCREMENT,',
        '  customer_id INT NOT NULL,',
        '  status VARCHAR(16) NOT NULL,',
        '  total_amount DECIMAL(10, 2) NOT NULL,',
        '  created_at DATETIME NOT NULL,',
        '  PRIMARY KEY (id, created_at),',
        '  KEY idx_orders_created_at (created_at)',
        ') PARTITION BY RANGE COLUMNS (created_at) (',
        v_parts,
        'PARTITION pmax VALUES LESS THAN (MAXVALUE))'
    );
    PREPARE stmt FROM @ddl;
    EXECUTE stmt;
    DEALLOCATE PREPARE stmt;

    CREATE TABLE order_items (
        id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        order_id BIGINT NOT NULL,
        order_created_at DATETIME NOT NULL,
        product_id INT NOT NULL,
        quantity INT NOT NULL,
        price DECIMAL(10, 2) NOT NULL,
        KEY idx_order_items_order (order_id, order_created_at)
    );

    CREATE TABLE events (
        id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        type VARCHAR(16) NOT NULL,
        payload JSON NOT NULL,
        created_at DATETIME NOT NULL,
        KEY idx_events_created_at (created_at)
    );

    SET SESSION cte_max_recursion_depth = 100000;

    -- orders, in chunks of 100k rows
    SET v_done = 0;
    WHILE v_done < p_orders DO
        SET v_chunk = LEAST(100000, p_orders - v_done);
        SET v_seed = p_seed + v_done * 10;
        SET @sql = CONCAT(
            'INSERT INTO orders (customer_id, status, total_amount, created_at) ',
            'WITH RECURSIVE seq (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ', v_chunk, ') ',
            'SELECT FLOOR(RAND(', v_seed + 1, ') * 9999) + 1, ',
            'ELT(FLOOR(RAND(', v_seed + 2, ') * 4) + 1, ''new'', ''paid'', ''shipped'', ''cancelled''), ',
            'ROUND(RAND(', v_seed + 3, ') * 990 + 10, 2), ',
            'NOW() - INTERVAL FLOOR(RAND(', v_seed + 4, ') * ', p_days * 86400, ') SECOND ',
            'FROM seq'
        );
        PREPARE stmt FROM @sql;
        EXECUTE stmt;
        DEALLOCATE PREPARE stmt;
        SET v_done = v_done + v_chunk;
    END WHILE;

    -- order_items: 1-3 items per order
    SET v_seed = p_seed + 1000000000;
    SET @sql = CONCAT(
        'INSERT INTO order_items (order_id, order_created_at, product_id, quantity, price) ',
        'SELECT o.id, o.created_at, ',
        'FLOOR(RAND(', v_seed + 1, ') * 999) + 1, ',
        'FLOOR(RAND(', v_seed + 2, ') * 4) + 1, ',
        'ROUND(RAND(', v_seed + 3, ') * 490 + 10, 2) ',
        'FROM orders o JOIN (SELECT 1 AS k UNION ALL SELECT 2 UNION ALL SELECT 3) n ',
        'ON n.k <= 1 + o.id % 3 ORDER BY o.id, n.k'
    );
    PREPARE stmt FROM @sql;
    EXECUTE stmt;
    DEALLOCATE PREPARE stmt;

    -- events, twice as many as orders
    SET v_total = p_orders * 2;
    SET v_done = 0;
    WHILE v_done < v_total DO
        SET v_chunk = LEAST(100000, v_total - v_done);
        SET v_seed = p_seed + 2000000000 + v_done * 10;
        SET @sql = CONCAT(
            'INSERT INTO events (user_id, type, payload, created_at) ',
            'WITH RECURSIVE seq (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ', v_chunk, ') ',
            'SELECT FLOOR(RAND(', v_seed + 1, ') * 9999) + 1, ',
            'ELT(FLOOR(RAND(', v_seed + 2, ') * 4) + 1, ''login'', ''view'', ''click'', ''purchase''), ',
            'JSON_OBJECT(''source'', ''demo'', ''value'', FLOOR(RAND(', v_seed + 3, ') * 100)), ',
            'NOW() - INTERVAL FLOOR(RAND(', v_seed + 4, ') * ', p_days * 86400, ') SECOND ',
            'FROM seq'
        );
        PREPARE stmt FROM @sql;
        EXECUTE stmt;
        DEALLOCATE PREPARE stmt;
        SET v_done = v_done + v_chunk;
    END WHILE;

    ANALYZE TABLE orders, order_items, events;
END$$

DELIMITER ;
