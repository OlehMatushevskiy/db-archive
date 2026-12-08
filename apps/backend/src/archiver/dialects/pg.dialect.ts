import { BadRequestException } from '@nestjs/common';
import type { DbDriver } from '../../drivers/db-driver.js';
import type {
  AgeBucketDto,
  CapabilitiesDto,
  CreatePolicyDto,
  PolicyDto,
  PreviewDto,
  RunDto,
  ScheduleDto,
  SchedulerStatusDto,
  TableInfoDto,
  UpdatePolicyDto,
} from '../archiver.dto.js';
import {
  type ArchiverDialect,
  childrenFromStored,
  childrenToStored,
  policyPatchColumns,
  toNullableNumber,
  toNumber,
} from './archiver-dialect.js';

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`;

const CAPABILITIES_SQL = `
SELECT current_setting('server_version') AS version,
       current_database() AS database,
       (SELECT extversion FROM pg_extension WHERE extname = 'pg_cron') AS pg_cron_version,
       EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pg_cron') AS pg_cron_available,
       current_setting('shared_preload_libraries') LIKE '%pg_cron%' AS pg_cron_preloaded,
       current_setting('cron.database_name', true) AS cron_database,
       EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'aws_s3') AS aws_s3_installed,
       to_regclass('dbarchive.meta') IS NOT NULL AS archiver_installed`;

const TABLES_SQL = `
SELECT n.nspname AS schema,
       c.relname AS name,
       c.relkind = 'p' AS partitioned,
       (SELECT count(*) FROM pg_partition_tree(c.oid) t WHERE t.isleaf AND t.relid <> c.oid) AS partitions,
       (SELECT coalesce(sum(pg_total_relation_size(t.relid)), 0) FROM unnest(leaf_set.oids) AS t (relid)) AS total_bytes,
       -- reltuples is -1 until the first ANALYZE; fall back to the live-tuple counter.
       (SELECT coalesce(sum(CASE WHEN pc.reltuples < 0 THEN pg_stat_get_live_tuples(pc.oid) ELSE pc.reltuples END), 0)
          FROM unnest(leaf_set.oids) AS t (relid) JOIN pg_class pc ON pc.oid = t.relid) AS row_estimate,
       ARRAY(SELECT a.attname::text FROM pg_attribute a
              WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
                AND a.atttypid IN ('timestamptz'::regtype, 'timestamp'::regtype, 'date'::regtype)
              ORDER BY a.attnum) AS date_columns
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
-- pg_partition_tree() is empty for plain tables, so they count as their own single leaf.
CROSS JOIN LATERAL (
    SELECT array_agg(relid) AS oids FROM (
        SELECT t.relid FROM pg_partition_tree(c.oid) t WHERE t.isleaf
        UNION SELECT c.oid WHERE c.relkind = 'r'
    ) l
) leaf_set
WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition
  AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast', 'dbarchive', 'cron')
  AND n.nspname NOT LIKE 'pg_temp%'
ORDER BY n.nspname = 'archive', n.nspname, c.relname`;

const toPolicy = (row: any): PolicyDto => ({
  id: row.id,
  name: row.name,
  sourceTable: row.source_table,
  dateColumn: row.date_column,
  keyColumns: row.key_columns,
  method: row.method,
  params: row.params,
  batchSize: row.batch_size,
  children: childrenFromStored(row.children),
  target: row.target,
  schedule: row.schedule ?? null,
  enabled: row.enabled,
  nextRunAt: null,
  createdAt: row.created_at,
});

export class PgDialect implements ArchiverDialect {
  async version(db: DbDriver): Promise<string> {
    const [row] = await db.query<{ version: string }>(
      "SELECT current_setting('server_version') AS version",
    );
    return row.version;
  }

  async capabilities(
    db: DbDriver,
    bundledVersion: string,
  ): Promise<CapabilitiesDto> {
    const [r] = await db.query(CAPABILITIES_SQL);
    let installedVersion: string | null = null;
    if (r.archiver_installed) {
      const [meta] = await db.query<{ value: string }>(
        "SELECT value FROM dbarchive.meta WHERE key = 'version'",
      );
      installedVersion = meta?.value ?? null;
    }

    const warnings: string[] = [];
    if (!r.pg_cron_available) {
      warnings.push('pg_cron is not available on this server');
    } else if (!r.pg_cron_preloaded) {
      warnings.push(
        'pg_cron must be in shared_preload_libraries (server restart or RDS parameter group)',
      );
    } else if (r.cron_database !== r.database) {
      warnings.push(
        `pg_cron runs jobs only in database "${r.cron_database}" (cron.database_name)`,
      );
    } else if (!r.pg_cron_version) {
      warnings.push(
        'pg_cron is preloaded but not created here; the installer will run CREATE EXTENSION pg_cron',
      );
    }

    return {
      engine: 'postgres',
      version: r.version,
      database: r.database,
      scheduler: {
        name: 'pg_cron',
        available: r.pg_cron_available && r.pg_cron_preloaded,
        enabled: Boolean(r.pg_cron_version) && r.cron_database === r.database,
        version: r.pg_cron_version,
      },
      s3Export: r.aws_s3_installed,
      archiver: {
        installed: r.archiver_installed,
        version: installedVersion,
        bundledVersion,
      },
      warnings,
    };
  }

  async prepareInstall(db: DbDriver): Promise<void> {
    const [r] = await db.query(CAPABILITIES_SQL);
    if (
      !r.pg_cron_version &&
      r.pg_cron_preloaded &&
      r.cron_database === r.database
    ) {
      await db.query('CREATE EXTENSION IF NOT EXISTS pg_cron');
    }
  }

  async listTables(db: DbDriver): Promise<TableInfoDto[]> {
    const rows = await db.query(TABLES_SQL);
    return rows.map((r) => ({
      schema: r.schema,
      name: r.name,
      fullName: `${r.schema}.${r.name}`,
      rowEstimate: toNumber(r.row_estimate),
      totalBytes: toNumber(r.total_bytes),
      partitioned: r.partitioned,
      partitions: toNumber(r.partitions),
      dateColumns: r.date_columns,
      isArchive: r.schema === 'archive',
    }));
  }

  async ageHistogram(
    db: DbDriver,
    table: TableInfoDto,
    column: string,
  ): Promise<AgeBucketDto[]> {
    const rows = await db.query(
      `SELECT to_char(date_trunc('month', ${quoteIdent(column)}), 'YYYY-MM-DD') AS month, count(*) AS cnt
       FROM ${quoteIdent(table.schema)}.${quoteIdent(table.name)}
       GROUP BY 1 ORDER BY 1`,
    );
    return rows.map((r) => ({ month: r.month, rows: toNumber(r.cnt) }));
  }

  async listPolicies(db: DbDriver): Promise<PolicyDto[]> {
    return (await db.query('SELECT * FROM dbarchive.policy ORDER BY id')).map(
      toPolicy,
    );
  }

  async getPolicy(db: DbDriver, id: number): Promise<PolicyDto | null> {
    const [row] = await db.query(
      'SELECT * FROM dbarchive.policy WHERE id = $1',
      [id],
    );
    return row ? toPolicy(row) : null;
  }

  async createPolicy(db: DbDriver, input: CreatePolicyDto): Promise<PolicyDto> {
    const [row] = await db.query(
      `INSERT INTO dbarchive.policy (name, source_table, date_column, key_columns, method, params, batch_size, children)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        input.name,
        input.sourceTable,
        input.dateColumn,
        input.keyColumns ?? ['id'],
        input.method,
        JSON.stringify(input.params),
        input.batchSize ?? 10000,
        JSON.stringify(childrenToStored(input.children ?? [])),
      ],
    );
    return toPolicy(row);
  }

  async updatePolicy(
    db: DbDriver,
    id: number,
    patch: UpdatePolicyDto,
  ): Promise<void> {
    const columns = policyPatchColumns(patch);
    if (columns.length === 0) {
      return;
    }
    const sets = columns.map(([column], i) => `${column} = $${i + 1}`);
    await db.query(
      `UPDATE dbarchive.policy SET ${sets.join(', ')} WHERE id = $${columns.length + 1}`,
      [...columns.map(([, value]) => value), id],
    );
  }

  async deletePolicy(db: DbDriver, id: number): Promise<void> {
    await db.query('SELECT dbarchive.unschedule($1)', [id]);
    await db.query('DELETE FROM dbarchive.policy WHERE id = $1', [id]);
  }

  async schedule(
    db: DbDriver,
    id: number,
    schedule: ScheduleDto,
  ): Promise<void> {
    if (!schedule.cron) {
      throw new BadRequestException(
        'PostgreSQL schedules use pg_cron: pass "cron", e.g. "0 3 * * *" or "30 seconds"',
      );
    }
    await db.query('SELECT dbarchive.schedule($1, $2)', [id, schedule.cron]);
  }

  async unschedule(db: DbDriver, id: number): Promise<void> {
    await db.query('SELECT dbarchive.unschedule($1)', [id]);
  }

  async preview(db: DbDriver, id: number): Promise<PreviewDto> {
    const [r] = await db.query('SELECT * FROM dbarchive.preview($1)', [id]);
    return {
      rowsToArchive: toNumber(r.rows_to_archive),
      childRowsToArchive: toNumber(r.child_rows_to_archive),
      approxBytes: toNumber(r.approx_bytes),
    };
  }

  // Simple query protocol with inlined integers: the procedure COMMITs per batch,
  // which PostgreSQL only allows in a top-level CALL.
  async run(db: DbDriver, id: number, maxBatches?: number): Promise<void> {
    const batches =
      maxBatches === undefined ? 'NULL' : String(Math.trunc(maxBatches));
    await db.runScript(
      `CALL dbarchive.run_policy(${Math.trunc(id)}, ${batches})`,
    );
  }

  // restore_run is a function, so the whole restore is one transaction.
  async restore(db: DbDriver, runId: number): Promise<void> {
    await db.query('SELECT dbarchive.restore_run($1)', [Math.trunc(runId)]);
  }

  async listRuns(
    db: DbDriver,
    policyId: number | undefined,
    limit: number,
  ): Promise<RunDto[]> {
    const rows = await db.query(
      `SELECT r.*, (extract(epoch FROM r.finished_at - r.started_at) * 1000)::bigint AS duration_ms,
              (SELECT max(x.id) FROM dbarchive.run_log x WHERE x.restored_run_id = r.id) AS restored_by_run_id
       FROM dbarchive.run_log r
       WHERE $1::int IS NULL OR r.policy_id = $1
       ORDER BY r.id DESC LIMIT $2`,
      [policyId ?? null, limit],
    );
    return rows.map((r) => ({
      id: toNumber(r.id),
      policyId: r.policy_id,
      policyName: r.policy_name,
      method: r.method,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      status: r.status,
      batches: r.batches,
      rowsArchived: toNumber(r.rows_archived),
      childRowsArchived: toNumber(r.child_rows_archived),
      rowsDeleted: toNumber(r.rows_deleted),
      error: r.error,
      durationMs: toNullableNumber(r.duration_ms),
      restoredByRunId: toNullableNumber(r.restored_by_run_id),
    }));
  }

  async schedulerStatus(db: DbDriver): Promise<SchedulerStatusDto> {
    const [{ installed }] = await db.query(
      "SELECT to_regnamespace('cron') IS NOT NULL AS installed",
    );
    if (!installed) {
      return { name: 'pg_cron', enabled: false, jobs: [] };
    }
    const rows = await db.query(
      `SELECT j.jobname, j.schedule, j.active, d.start_time, d.status
       FROM cron.job j
       LEFT JOIN LATERAL (
           SELECT start_time, status FROM cron.job_run_details r
           WHERE r.jobid = j.jobid ORDER BY runid DESC LIMIT 1
       ) d ON true
       WHERE j.jobname LIKE 'dbarchive-policy-%' AND j.database = current_database()
       ORDER BY j.jobid`,
    );
    return {
      name: 'pg_cron',
      enabled: true,
      jobs: rows.map((r) => ({
        name: r.jobname,
        schedule: r.schedule,
        active: r.active,
        lastRunAt: r.start_time ?? null,
        lastStatus: r.status ?? null,
      })),
    };
  }
}
