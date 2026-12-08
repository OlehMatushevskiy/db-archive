import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import mysql, { type Connection, type ResultSetHeader, type RowDataPacket } from 'mysql2/promise';
import { splitMysqlScript } from '../src/drivers/mysql-script.js';
import { ARCHIVER_DIR } from './support/env.js';

// Restore tests for the MySQL archiver. The package always lives in the databases
// `dbarchive` and `archive`, so these tests need a server they may reset. Start one with:
//   docker run -d --name db-mysql-test -e MYSQL_ROOT_PASSWORD=test-root -p 3307:3306 mysql:8.4
// and set TEST_MYSQL_PORT / TEST_MYSQL_ROOT_PASSWORD if they differ from the defaults.
const config = {
  host: '127.0.0.1',
  port: Number(process.env.TEST_MYSQL_PORT ?? 3307),
  user: 'root',
  password: process.env.TEST_MYSQL_ROOT_PASSWORD ?? 'test-root',
  // MySQL 8.4 authenticates with caching_sha2_password. Without a warm cache (for example
  // right after the container starts) the plain connection is refused, so use TLS.
  ssl: { rejectUnauthorized: false },
};
const TEST_DB = 'archive_test';
// The event scheduler is not needed for these tests, so 090_schedule.sql is left out.
const PACKAGE_FILES = ['001_core.sql', '010_ttl.sql', '020_restore.sql', '030_partition.sql'];

async function freshDatabase(): Promise<Connection> {
  const c = await mysql.createConnection(config);
  for (const db of ['dbarchive', 'archive', TEST_DB]) {
    await c.query(`DROP DATABASE IF EXISTS \`${db}\``);
  }
  await c.query(`CREATE DATABASE \`${TEST_DB}\``);
  for (const f of PACKAGE_FILES) {
    const statements = splitMysqlScript(readFileSync(resolve(ARCHIVER_DIR('mysql'), f), 'utf8'));
    for (const s of statements) await c.query(s);
  }
  return c;
}

// 600 rows older than a year (they must move) and 400 recent rows (they must stay).
async function seed(c: Connection) {
  await c.query(`
    CREATE TABLE \`${TEST_DB}\`.events (
      id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      type VARCHAR(16) NOT NULL,
      payload JSON NOT NULL,
      created_at DATETIME NOT NULL,
      KEY idx_events_created_at (created_at)
    )`);
  await c.query(`
    INSERT INTO \`${TEST_DB}\`.events (user_id, type, payload, created_at)
    WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < 600)
    SELECT n, 'old', JSON_OBJECT('n', n), NOW() - INTERVAL (500 + n % 200) DAY FROM s`);
  await c.query(`
    INSERT INTO \`${TEST_DB}\`.events (user_id, type, payload, created_at)
    WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < 400)
    SELECT n, 'new', JSON_OBJECT('n', n), NOW() - INTERVAL (n % 100) DAY FROM s`);

  // Monthly RANGE COLUMNS partitions from 900 days ago to 60 days ahead, plus pmax.
  const parts: string[] = [];
  const start = new Date();
  start.setUTCDate(1);
  start.setUTCDate(start.getUTCDate() - 1);
  const first = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
  first.setUTCDate(first.getUTCDate() - 900);
  const end = new Date(Date.now() + 60 * 86400_000);
  for (let d = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), 1)); d <= end; ) {
    const next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
    const name = `p${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    parts.push(`PARTITION ${name} VALUES LESS THAN ('${next.toISOString().slice(0, 10)}')`);
    d.setTime(next.getTime());
  }
  parts.push('PARTITION pmax VALUES LESS THAN (MAXVALUE)');
  await c.query(`
    CREATE TABLE \`${TEST_DB}\`.events_monthly (
      id BIGINT NOT NULL,
      user_id INT NOT NULL,
      type VARCHAR(16) NOT NULL,
      payload JSON NOT NULL,
      created_at DATETIME NOT NULL,
      PRIMARY KEY (id, created_at)
    ) PARTITION BY RANGE COLUMNS(created_at) (${parts.join(', ')})`);
  await c.query(`INSERT INTO \`${TEST_DB}\`.events_monthly SELECT id, user_id, type, payload, created_at FROM \`${TEST_DB}\`.events`);
}

async function addPolicy(
  c: Connection,
  name: string,
  source: string,
  method: 'ttl' | 'partition' | 'cold_score',
  params = '{"days": 365}',
) {
  const [r] = await c.query<ResultSetHeader>(
    `INSERT INTO dbarchive.policy (name, source_table, date_column, key_columns, method, params, batch_size, children, target, enabled)
     VALUES (?, ?, 'created_at', JSON_ARRAY('id'), ?, CAST(? AS JSON), 10000, JSON_ARRAY(), 'table', FALSE)`,
    [name, source, method, params],
  );
  return r.insertId;
}

// Rows of the last 89.5 days. MySQL NOW() has one-second resolution, so a window edge
// exactly at 90 days can flip between the seed and the run; half a day of margin avoids that.
async function recentRows(c: Connection): Promise<number> {
  const [rows] = await c.query<RowDataPacket[]>(
    `SELECT COUNT(*) AS n FROM \`${TEST_DB}\`.events_monthly WHERE created_at >= NOW() - INTERVAL 2148 HOUR`,
  );
  return Number(rows[0].n);
}

async function lastArchiveRun(c: Connection, policyId: number) {
  const [rows] = await c.query<RowDataPacket[]>(
    `SELECT id, status FROM dbarchive.run_log WHERE policy_id = ? AND method <> 'restore' ORDER BY id DESC LIMIT 1`,
    [policyId],
  );
  return rows[0] as { id: number; status: string };
}

async function count(c: Connection, table: string): Promise<number> {
  const [rows] = await c.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM ${table}`);
  return Number(rows[0].n);
}

describe('MySQL archiver: restore', () => {
  let c: Connection;

  beforeEach(async () => {
    c = await freshDatabase();
    await seed(c);
  });

  afterEach(async () => {
    await c.end();
  });

  it('returns every row of a TTL run and empties the archive copy', async () => {
    const policy = await addPolicy(c, 'ttl-restore', `${TEST_DB}.events`, 'ttl');
    await c.query('CALL dbarchive.run_policy(?, NULL)', [policy]);
    const run = await lastArchiveRun(c, policy);

    expect(run.status).toBe('success');
    expect(await count(c, `\`${TEST_DB}\`.events`)).toBe(400);
    expect(await count(c, '`archive`.events')).toBe(600);

    await c.query('CALL dbarchive.restore_run(?)', [run.id]);

    expect(await count(c, `\`${TEST_DB}\`.events`)).toBe(1000);
    expect(await count(c, '`archive`.events')).toBe(0);
    const [log] = await c.query<RowDataPacket[]>(
      `SELECT method, status, restored_run_id FROM dbarchive.run_log WHERE restored_run_id = ?`,
      [run.id],
    );
    expect(log).toEqual([{ method: 'restore', status: 'success', restored_run_id: run.id }]);
  });

  it('refuses to restore the same run twice', async () => {
    const policy = await addPolicy(c, 'ttl-twice', `${TEST_DB}.events`, 'ttl');
    await c.query('CALL dbarchive.run_policy(?, NULL)', [policy]);
    const run = await lastArchiveRun(c, policy);
    await c.query('CALL dbarchive.restore_run(?)', [run.id]);

    await expect(c.query('CALL dbarchive.restore_run(?)', [run.id])).rejects.toThrow(/already restored/);
    expect(await count(c, `\`${TEST_DB}\`.events`)).toBe(1000);
  });

  it('refuses to restore a run that did not succeed', async () => {
    const policy = await addPolicy(c, 'ttl-failed', `${TEST_DB}.events`, 'ttl');
    const [r] = await c.query<ResultSetHeader>(
      `INSERT INTO dbarchive.run_log (policy_id, policy_name, method, status, finished_at, error)
       VALUES (?, 'ttl-failed', 'ttl', 'failed', CURRENT_TIMESTAMP(6), 'simulated')`,
      [policy],
    );

    await expect(c.query('CALL dbarchive.restore_run(?)', [r.insertId])).rejects.toThrow(/only successful runs/);
  });

  it('exchanges the moved partitions back for a partition run', async () => {
    const policy = await addPolicy(c, 'partition-restore', `${TEST_DB}.events_monthly`, 'partition');
    await c.query('CALL dbarchive.run_policy(?, NULL)', [policy]);
    const run = await lastArchiveRun(c, policy);

    expect(run.status).toBe('success');
    expect(await count(c, `\`${TEST_DB}\`.events_monthly`)).toBe(400);
    const [logged] = await c.query<RowDataPacket[]>(
      `SELECT SUM(row_count) AS rows_moved FROM dbarchive.partition_log WHERE run_id = ?`,
      [run.id],
    );
    expect(Number(logged[0].rows_moved)).toBe(600);

    await c.query('CALL dbarchive.restore_run(?)', [run.id]);

    expect(await count(c, `\`${TEST_DB}\`.events_monthly`)).toBe(1000);
    const [archived] = await c.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'archive' AND TABLE_NAME LIKE 'events_monthly\\_\\_%'`,
    );
    expect(Number(archived[0].n)).toBe(0);
  });

  it('archives the partitions the cold score selects and restores them', async () => {
    const policy = await addPolicy(c, 'cold-score', `${TEST_DB}.events_monthly`, 'cold_score', '{"max_age_days": 730, "threshold": 0.6}');
    const recentBefore = await recentRows(c);
    await c.query('CALL dbarchive.partition_candidates(?)', [policy]);
    const [selected] = await c.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM dbarchive._pcand');
    expect(Number(selected[0].n)).toBeGreaterThan(0);

    await c.query('CALL dbarchive.run_policy(?, NULL)', [policy]);
    const run = await lastArchiveRun(c, policy);
    expect(run.status).toBe('success');
    const [logged] = await c.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM dbarchive.partition_log WHERE run_id = ?`,
      [run.id],
    );
    expect(Number(logged[0].n)).toBe(Number(selected[0].n));
    expect(await recentRows(c)).toBe(recentBefore);

    await c.query('CALL dbarchive.restore_run(?)', [run.id]);
    expect(await count(c, `\`${TEST_DB}\`.events_monthly`)).toBe(1000);
  });

  it('restores nothing when an archived partition was changed', async () => {
    const policy = await addPolicy(c, 'partition-tampered', `${TEST_DB}.events_monthly`, 'partition');
    await c.query('CALL dbarchive.run_policy(?, NULL)', [policy]);
    const run = await lastArchiveRun(c, policy);
    const [part] = await c.query<RowDataPacket[]>(
      // Empty partitions are logged too, so pick one that actually holds rows.
      `SELECT archived_as FROM dbarchive.partition_log WHERE run_id = ? AND row_count > 0 ORDER BY row_count DESC LIMIT 1`,
      [run.id],
    );
    const archived: string = part[0].archived_as;

    // Change one archived row behind the archiver's back.
    await c.query(`UPDATE ${archived} SET type = 'changed' LIMIT 1`);

    await expect(c.query('CALL dbarchive.restore_run(?)', [run.id])).rejects.toThrow(/changed; nothing restored/);
    // Verification runs before any exchange: the source is still missing those rows.
    expect(await count(c, `\`${TEST_DB}\`.events_monthly`)).toBe(400);
    expect(await count(c, archived)).toBeGreaterThan(0);
    const [restored] = await c.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM dbarchive.run_log WHERE restored_run_id = ?`,
      [run.id],
    );
    expect(Number(restored[0].n)).toBe(0);
  });
});

async function partitionCount(c: Connection): Promise<number> {
  const [rows] = await c.query<RowDataPacket[]>(
    `SELECT COUNT(*) AS n FROM information_schema.PARTITIONS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'events_monthly' AND PARTITION_NAME IS NOT NULL`,
    [TEST_DB],
  );
  return Number(rows[0].n);
}

describe('MySQL archiver: failed partition run', () => {
  let c: Connection;

  beforeEach(async () => {
    c = await freshDatabase();
    await seed(c);
  });

  afterEach(async () => {
    await c.end();
  });

  it('exchanges back the partitions it moved when a later move fails', async () => {
    const partitionsBefore = await partitionCount(c);
    // A table already named like the archive copy of p202501 makes that move fail;
    // the older partitions are moved before it and must be put back.
    await c.query('CREATE TABLE archive.events_monthly__p202501 (id BIGINT NULL)');
    const policy = await addPolicy(c, 'partition-rollback', `${TEST_DB}.events_monthly`, 'partition');

    await c.query('CALL dbarchive.run_policy(?, NULL)', [policy]);
    const run = await lastArchiveRun(c, policy);

    expect(run.status).toBe('failed');
    const [log] = await c.query<RowDataPacket[]>('SELECT error FROM dbarchive.run_log WHERE id = ?', [run.id]);
    expect(String(log[0].error)).toMatch(/already exists/i);
    expect(await count(c, `\`${TEST_DB}\`.events_monthly`)).toBe(1000);
    expect(await partitionCount(c)).toBe(partitionsBefore);
    const [logged] = await c.query<RowDataPacket[]>(
      'SELECT COUNT(*) AS n FROM dbarchive.partition_log WHERE run_id = ?',
      [run.id],
    );
    expect(Number(logged[0].n)).toBe(0);
    const [arc] = await c.query<RowDataPacket[]>(
      `SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'archive' ORDER BY TABLE_NAME`,
    );
    // Only the table that caused the failure is left; every moved copy was dropped.
    expect(arc.map((r) => r.TABLE_NAME)).toEqual(['events_monthly__p202501']);
  });
});

describe('MySQL archiver: repeated partition run', () => {
  let c: Connection;

  beforeEach(async () => {
    c = await freshDatabase();
    await seed(c);
  });

  afterEach(async () => {
    await c.end();
  });

  it('skips partitions moved by an earlier run instead of failing on their archive tables', async () => {
    const policy = await addPolicy(c, 'partition-repeat', `${TEST_DB}.events_monthly`, 'partition');
    await c.query('CALL dbarchive.run_policy(?, NULL)', [policy]);
    const first = await lastArchiveRun(c, policy);
    expect(first.status).toBe('success');
    const [archivedBefore] = await c.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'archive' AND TABLE_NAME LIKE 'events_monthly\\_\\_%'`,
    );

    // The moved partitions are empty in the source now, but their archive tables exist.
    await c.query('CALL dbarchive.run_policy(?, NULL)', [policy]);
    const second = await lastArchiveRun(c, policy);

    expect(second.status).toBe('success');
    expect(second.id).not.toBe(first.id);
    const [logged] = await c.query<RowDataPacket[]>(
      'SELECT COUNT(*) AS n FROM dbarchive.partition_log WHERE run_id = ?',
      [second.id],
    );
    expect(Number(logged[0].n)).toBe(0);
    expect(await count(c, `\`${TEST_DB}\`.events_monthly`)).toBe(400);
    const [archivedAfter] = await c.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'archive' AND TABLE_NAME LIKE 'events_monthly\\_\\_%'`,
    );
    expect(Number(archivedAfter[0].n)).toBe(Number(archivedBefore[0].n));
  });
});
