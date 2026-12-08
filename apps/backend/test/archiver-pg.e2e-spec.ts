import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';
import { ARCHIVER_DIR, loadRootEnv } from './support/env.js';

// Restore tests for the PostgreSQL archiver. They use a throwaway database
// (archive_test) on the local Postgres from docker-compose, so the demo data is untouched.
const { Client } = pg;
const env = loadRootEnv();
const admin = {
  host: env.PG_HOST ?? 'localhost',
  port: Number(env.PG_PORT ?? 5432),
  user: env.PG_USER,
  password: env.PG_PASSWORD,
};
const TEST_DB = 'archive_test';
// pg_cron is not installed in the test database, so 090_schedule.sql is left out.
const PACKAGE_FILES = ['001_core.sql', '010_ttl.sql', '020_restore.sql', '030_partition.sql'];

async function freshDatabase(): Promise<Client> {
  const a = new Client({ ...admin, database: 'postgres' });
  await a.connect();
  await a.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  await a.query(`CREATE DATABASE ${TEST_DB}`);
  await a.end();

  const c = new Client({ ...admin, database: TEST_DB });
  await c.connect();
  for (const f of PACKAGE_FILES) {
    await c.query(readFileSync(resolve(ARCHIVER_DIR('postgres'), f), 'utf8'));
  }
  return c;
}

// 600 rows older than a year (they must move) and 400 recent rows (they must stay).
async function seed(c: Client) {
  await c.query(`
    CREATE TABLE events (
      id bigserial PRIMARY KEY,
      user_id int NOT NULL,
      type text NOT NULL,
      payload jsonb NOT NULL DEFAULT '{}',
      created_at timestamptz NOT NULL
    )`);
  await c.query(`
    INSERT INTO events (user_id, type, created_at)
    SELECT g, 'old', now() - make_interval(days => 500 + g % 200) FROM generate_series(1, 600) g`);
  await c.query(`
    INSERT INTO events (user_id, type, created_at)
    SELECT g, 'new', now() - make_interval(days => g % 100) FROM generate_series(1, 400) g`);

  await c.query(`
    CREATE TABLE events_monthly (
      id bigint NOT NULL,
      user_id int NOT NULL,
      type text NOT NULL,
      payload jsonb NOT NULL,
      created_at timestamptz NOT NULL,
      PRIMARY KEY (id, created_at)
    ) PARTITION BY RANGE (created_at)`);
  await c.query(`
    DO $$
    DECLARE m date;
    BEGIN
      FOR m IN SELECT generate_series(
          date_trunc('month', now() - interval '900 days')::date,
          date_trunc('month', now() + interval '60 days')::date,
          interval '1 month')::date LOOP
        EXECUTE format(
          'CREATE TABLE events_monthly_%s PARTITION OF events_monthly FOR VALUES FROM (%L) TO (%L)',
          to_char(m, 'YYYY_MM'), m, (m + interval '1 month')::date);
      END LOOP;
    END $$`);
  await c.query(`INSERT INTO events_monthly SELECT id, user_id, type, payload, created_at FROM events`);
}

async function addPolicy(
  c: Client,
  name: string,
  source: string,
  method: 'ttl' | 'partition' | 'cold_score',
  params = '{"days": 365}',
): Promise<number> {
  const r = await c.query(
    `INSERT INTO dbarchive.policy (name, source_table, date_column, key_columns, method, params, batch_size, children, target, enabled)
     VALUES ($1, $2, 'created_at', '{id}', $3, $4, 10000, '[]', 'table', false)
     RETURNING id`,
    [name, source, method, params],
  );
  return r.rows[0].id;
}

// Rows of the last 90 days: no partition holding them can reach the cold threshold.
async function recentRows(c: Client): Promise<number> {
  const r = await c.query(
    `SELECT count(*)::int AS n FROM public.events_monthly WHERE created_at >= now() - interval '90 days'`,
  );
  return r.rows[0].n;
}

async function lastArchiveRun(c: Client, policyId: number) {
  const r = await c.query(
    `SELECT id, status FROM dbarchive.run_log WHERE policy_id = $1 AND method <> 'restore' ORDER BY id DESC LIMIT 1`,
    [policyId],
  );
  return r.rows[0] as { id: number; status: string };
}

async function count(c: Client, table: string): Promise<number> {
  const r = await c.query(`SELECT count(*)::int AS n FROM ${table}`);
  return r.rows[0].n;
}

describe('PostgreSQL archiver: restore', () => {
  let c: Client;

  beforeEach(async () => {
    c = await freshDatabase();
    await seed(c);
  });

  afterEach(async () => {
    await c.end();
  });

  it('returns every row of a TTL run and empties the archive copy', async () => {
    const policy = await addPolicy(c, 'ttl-restore', 'public.events', 'ttl');
    await c.query('CALL dbarchive.run_policy($1)', [policy]);
    const run = await lastArchiveRun(c, policy);

    expect(run.status).toBe('success');
    expect(await count(c, 'public.events')).toBe(400);
    expect(await count(c, 'archive.events')).toBe(600);

    await c.query('SELECT dbarchive.restore_run($1)', [run.id]);

    expect(await count(c, 'public.events')).toBe(1000);
    expect(await count(c, 'archive.events')).toBe(0);
    const log = await c.query(
      `SELECT method, status, restored_run_id FROM dbarchive.run_log WHERE restored_run_id = $1`,
      [run.id],
    );
    expect(log.rows).toEqual([{ method: 'restore', status: 'success', restored_run_id: run.id }]);
  });

  it('refuses to restore the same run twice', async () => {
    const policy = await addPolicy(c, 'ttl-twice', 'public.events', 'ttl');
    await c.query('CALL dbarchive.run_policy($1)', [policy]);
    const run = await lastArchiveRun(c, policy);
    await c.query('SELECT dbarchive.restore_run($1)', [run.id]);

    await expect(c.query('SELECT dbarchive.restore_run($1)', [run.id])).rejects.toThrow(/already restored/);
    expect(await count(c, 'public.events')).toBe(1000);
  });

  it('refuses to restore a run that did not succeed', async () => {
    const policy = await addPolicy(c, 'ttl-failed', 'public.events', 'ttl');
    const failed = await c.query(
      `INSERT INTO dbarchive.run_log (policy_id, policy_name, method, status, finished_at, error)
       VALUES ($1, 'ttl-failed', 'ttl', 'failed', now(), 'simulated') RETURNING id`,
      [policy],
    );

    await expect(c.query('SELECT dbarchive.restore_run($1)', [failed.rows[0].id])).rejects.toThrow(
      /only successful runs/,
    );
  });

  it('attaches the moved partitions back for a partition run', async () => {
    const before = await c.query(`SELECT count(*)::int AS n FROM pg_inherits WHERE inhparent = 'public.events_monthly'::regclass`);
    const policy = await addPolicy(c, 'partition-restore', 'public.events_monthly', 'partition');
    await c.query('CALL dbarchive.run_policy($1)', [policy]);
    const run = await lastArchiveRun(c, policy);

    expect(run.status).toBe('success');
    expect(await count(c, 'public.events_monthly')).toBe(400);
    const logged = await c.query(`SELECT sum(row_count)::int AS rows FROM dbarchive.partition_log WHERE run_id = $1`, [run.id]);
    expect(logged.rows[0].rows).toBe(600);

    await c.query('SELECT dbarchive.restore_run($1)', [run.id]);

    expect(await count(c, 'public.events_monthly')).toBe(1000);
    const after = await c.query(`SELECT count(*)::int AS n FROM pg_inherits WHERE inhparent = 'public.events_monthly'::regclass`);
    expect(after.rows[0].n).toBe(before.rows[0].n);
    const leftover = await c.query(
      `SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'archive' AND tablename LIKE 'events_monthly_%'`,
    );
    expect(leftover.rows[0].n).toBe(0);
  });

  it('archives the partitions the cold score selects and restores them', async () => {
    const policy = await addPolicy(c, 'cold-score', 'public.events_monthly', 'cold_score', '{"max_age_days": 730, "threshold": 0.6}');
    const recentBefore = await recentRows(c);
    const selected = await c.query('SELECT count(*)::int AS n FROM dbarchive.partition_selection($1)', [policy]);
    expect(selected.rows[0].n).toBeGreaterThan(0);

    await c.query('CALL dbarchive.run_policy($1)', [policy]);
    const run = await lastArchiveRun(c, policy);
    expect(run.status).toBe('success');
    const logged = await c.query(`SELECT count(*)::int AS n FROM dbarchive.partition_log WHERE run_id = $1`, [run.id]);
    expect(logged.rows[0].n).toBe(selected.rows[0].n);
    expect(await recentRows(c)).toBe(recentBefore);

    await c.query('SELECT dbarchive.restore_run($1)', [run.id]);
    expect(await count(c, 'public.events_monthly')).toBe(1000);
  });

  it('restores nothing when an archived partition was changed', async () => {
    const policy = await addPolicy(c, 'partition-tampered', 'public.events_monthly', 'partition');
    await c.query('CALL dbarchive.run_policy($1)', [policy]);
    const run = await lastArchiveRun(c, policy);
    // Empty partitions are logged too, so pick one that actually holds rows.
    const part = await c.query(
      `SELECT archived_as FROM dbarchive.partition_log WHERE run_id = $1 AND row_count > 0 ORDER BY row_count DESC LIMIT 1`,
      [run.id],
    );
    const archived: string = part.rows[0].archived_as;

    // Change one archived row behind the archiver's back.
    await c.query(`UPDATE ${archived} SET type = 'changed' WHERE id = (SELECT min(id) FROM ${archived})`);

    await expect(c.query('SELECT dbarchive.restore_run($1)', [run.id])).rejects.toThrow(/checksum mismatch/);
    // The whole restore is one transaction: the partition is still in the archive, the source is unchanged.
    expect(await count(c, 'public.events_monthly')).toBe(400);
    expect(await count(c, archived)).toBeGreaterThan(0);
    const logged = await c.query(
      `SELECT count(*)::int AS n FROM dbarchive.run_log WHERE restored_run_id = $1`,
      [run.id],
    );
    expect(logged.rows[0].n).toBe(0);
  });
});

async function partitionCountPg(c: Client): Promise<number> {
  const r = await c.query(`SELECT count(*)::int AS n FROM pg_inherits WHERE inhparent = 'public.events_monthly'::regclass`);
  return r.rows[0].n;
}

describe('PostgreSQL archiver: failed partition run', () => {
  let c: Client;

  beforeEach(async () => {
    c = await freshDatabase();
    await seed(c);
  });

  afterEach(async () => {
    await c.end();
  });

  it('attaches back the partitions it moved when a later move fails', async () => {
    const partitionsBefore = await partitionCountPg(c);
    // A table already named like the archive copy of events_monthly_2025_01 makes that
    // move fail; the 2024 partitions are moved before it and must be put back.
    await c.query('CREATE TABLE archive.events_monthly_2025_01 (id bigint)');
    const policy = await addPolicy(c, 'partition-rollback-pg', 'public.events_monthly', 'partition');

    await c.query('CALL dbarchive.run_policy($1)', [policy]);
    const run = await lastArchiveRun(c, policy);

    expect(run.status).toBe('failed');
    const log = await c.query(`SELECT error FROM dbarchive.run_log WHERE id = $1`, [run.id]);
    expect(log.rows[0].error).toMatch(/already exists/);
    expect(await count(c, 'public.events_monthly')).toBe(1000);
    expect(await partitionCountPg(c)).toBe(partitionsBefore);
    const logged = await c.query(`SELECT count(*)::int AS n FROM dbarchive.partition_log WHERE run_id = $1`, [run.id]);
    expect(logged.rows[0].n).toBe(0);
    const arc = await c.query(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'archive' AND tablename LIKE 'events_monthly_%' ORDER BY tablename`,
    );
    // Only the table that caused the failure is left; every moved copy was returned.
    expect(arc.rows.map((r) => r.tablename)).toEqual(['events_monthly_2025_01']);
  });
});
