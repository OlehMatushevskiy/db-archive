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

const quoteIdent = (name: string) => `\`${name.replaceAll('`', '``')}\``;

const TABLES_SQL = `
SELECT t.TABLE_SCHEMA AS table_schema,
       t.TABLE_NAME AS table_name,
       t.TABLE_ROWS AS row_estimate,
       t.DATA_LENGTH + t.INDEX_LENGTH AS total_bytes,
       t.CREATE_OPTIONS LIKE '%partitioned%' AS partitioned,
       (SELECT COUNT(*) FROM information_schema.PARTITIONS p
         WHERE p.TABLE_SCHEMA = t.TABLE_SCHEMA AND p.TABLE_NAME = t.TABLE_NAME
           AND p.PARTITION_NAME IS NOT NULL) AS partitions,
       (SELECT GROUP_CONCAT(c.COLUMN_NAME ORDER BY c.ORDINAL_POSITION)
          FROM information_schema.COLUMNS c
         WHERE c.TABLE_SCHEMA = t.TABLE_SCHEMA AND c.TABLE_NAME = t.TABLE_NAME
           AND c.DATA_TYPE IN ('datetime', 'timestamp', 'date')) AS date_columns
FROM information_schema.TABLES t
WHERE t.TABLE_SCHEMA IN (DATABASE(), 'archive') AND t.TABLE_TYPE = 'BASE TABLE'
ORDER BY t.TABLE_SCHEMA = 'archive', t.TABLE_SCHEMA, t.TABLE_NAME`;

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
  schedule: row.schedule_every
    ? `every ${row.schedule_every} ${row.schedule_unit}`
    : null,
  enabled: Boolean(row.enabled),
  nextRunAt: row.next_run_at ?? null,
  createdAt: row.created_at,
});

export class MySqlDialect implements ArchiverDialect {
  async version(db: DbDriver): Promise<string> {
    const [row] = await db.query<{ version: string }>(
      'SELECT VERSION() AS version',
    );
    return row.version;
  }

  async capabilities(
    db: DbDriver,
    bundledVersion: string,
  ): Promise<CapabilitiesDto> {
    const [r] = await db.query(
      `SELECT VERSION() AS version, DATABASE() AS db, @@event_scheduler AS event_scheduler,
              EXISTS (SELECT 1 FROM information_schema.TABLES
                       WHERE TABLE_SCHEMA = 'dbarchive' AND TABLE_NAME = 'meta') AS archiver_installed`,
    );
    let installedVersion: string | null = null;
    if (r.archiver_installed) {
      const [meta] = await db.query<{ value: string }>(
        "SELECT value FROM dbarchive.meta WHERE `key` = 'version'",
      );
      installedVersion = meta?.value ?? null;
    }

    const warnings: string[] = [];
    if (r.event_scheduler === 'DISABLED') {
      warnings.push(
        'event_scheduler was disabled at server start; it cannot be turned on without a restart',
      );
    } else if (r.event_scheduler !== 'ON') {
      warnings.push(
        'event_scheduler is OFF: SET GLOBAL event_scheduler = ON (on RDS: parameter group)',
      );
    }

    return {
      engine: 'mysql',
      version: r.version,
      database: r.db,
      scheduler: {
        name: 'event_scheduler',
        available: r.event_scheduler !== 'DISABLED',
        enabled: r.event_scheduler === 'ON',
        version: null,
      },
      s3Export: false,
      archiver: {
        installed: Boolean(r.archiver_installed),
        version: installedVersion,
        bundledVersion,
      },
      warnings,
    };
  }

  async prepareInstall(): Promise<void> {}

  async listTables(db: DbDriver): Promise<TableInfoDto[]> {
    const rows = await db.query(TABLES_SQL);
    return rows.map((r) => ({
      schema: r.table_schema,
      name: r.table_name,
      fullName: `${r.table_schema}.${r.table_name}`,
      rowEstimate: toNumber(r.row_estimate),
      totalBytes: toNumber(r.total_bytes),
      partitioned: Boolean(r.partitioned),
      partitions: toNumber(r.partitions),
      dateColumns: r.date_columns ? String(r.date_columns).split(',') : [],
      isArchive: r.table_schema === 'archive',
    }));
  }

  async ageHistogram(
    db: DbDriver,
    table: TableInfoDto,
    column: string,
  ): Promise<AgeBucketDto[]> {
    const rows = await db.query(
      `SELECT DATE_FORMAT(${quoteIdent(column)}, '%Y-%m-01') AS month, COUNT(*) AS cnt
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
      'SELECT * FROM dbarchive.policy WHERE id = ?',
      [id],
    );
    return row ? toPolicy(row) : null;
  }

  async createPolicy(db: DbDriver, input: CreatePolicyDto): Promise<PolicyDto> {
    await db.query(
      `INSERT INTO dbarchive.policy (name, source_table, date_column, key_columns, method, params, batch_size, children)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.name,
        input.sourceTable,
        input.dateColumn,
        JSON.stringify(input.keyColumns ?? ['id']),
        input.method,
        JSON.stringify(input.params),
        input.batchSize ?? 10000,
        JSON.stringify(childrenToStored(input.children ?? [])),
      ],
    );
    const [row] = await db.query(
      'SELECT * FROM dbarchive.policy WHERE name = ?',
      [input.name],
    );
    return toPolicy(row);
  }

  async updatePolicy(
    db: DbDriver,
    id: number,
    patch: UpdatePolicyDto,
  ): Promise<void> {
    const columns = policyPatchColumns(patch).map(
      ([column, value]): [string, unknown] => [
        column,
        column === 'key_columns' ? JSON.stringify(value) : value,
      ],
    );
    if (columns.length === 0) {
      return;
    }
    const sets = columns.map(([column]) => `${column} = ?`);
    await db.query(
      `UPDATE dbarchive.policy SET ${sets.join(', ')} WHERE id = ?`,
      [...columns.map(([, value]) => value), id],
    );
  }

  async deletePolicy(db: DbDriver, id: number): Promise<void> {
    await db.query('CALL dbarchive.unschedule(?)', [id]);
    await db.query('DELETE FROM dbarchive.policy WHERE id = ?', [id]);
  }

  async schedule(
    db: DbDriver,
    id: number,
    schedule: ScheduleDto,
  ): Promise<void> {
    if (!schedule.every || !schedule.unit) {
      throw new BadRequestException(
        'MySQL schedules use the Event Scheduler: pass "every" and "unit", e.g. 1 DAY',
      );
    }
    await db.query('CALL dbarchive.schedule(?, ?, ?)', [
      id,
      schedule.every,
      schedule.unit,
    ]);
  }

  async unschedule(db: DbDriver, id: number): Promise<void> {
    await db.query('CALL dbarchive.unschedule(?)', [id]);
  }

  async preview(db: DbDriver, id: number): Promise<PreviewDto> {
    // CALL returns [result set, status]; the procedure's SELECT is the first result set.
    const [resultSet] = await db.query<any[]>('CALL dbarchive.preview(?)', [
      id,
    ]);
    const r = resultSet[0];
    return {
      rowsToArchive: toNumber(r.rows_to_archive),
      childRowsToArchive: toNumber(r.child_rows_to_archive),
      approxBytes: toNumber(r.approx_bytes),
    };
  }

  async run(db: DbDriver, id: number, maxBatches?: number): Promise<void> {
    await db.query('CALL dbarchive.run_policy(?, ?)', [id, maxBatches ?? null]);
  }

  // The procedure runs its own transaction and re-raises any error.
  async restore(db: DbDriver, runId: number): Promise<void> {
    await db.query('CALL dbarchive.restore_run(?)', [runId]);
  }

  async listRuns(
    db: DbDriver,
    policyId: number | undefined,
    limit: number,
  ): Promise<RunDto[]> {
    const rows = await db.query(
      `SELECT r.*, TIMESTAMPDIFF(MICROSECOND, r.started_at, r.finished_at) DIV 1000 AS duration_ms,
              (SELECT MAX(x.id) FROM dbarchive.run_log x WHERE x.restored_run_id = r.id) AS restored_by_run_id
       FROM dbarchive.run_log r
       WHERE ? IS NULL OR r.policy_id = ?
       ORDER BY r.id DESC LIMIT ?`,
      [policyId ?? null, policyId ?? null, limit],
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

  // The Event Scheduler keeps no run history, so per-policy status comes from run_log.
  async schedulerStatus(db: DbDriver): Promise<SchedulerStatusDto> {
    const [{ event_scheduler }] = await db.query(
      'SELECT @@event_scheduler AS event_scheduler',
    );
    const events = await db.query(
      `SELECT EVENT_NAME AS name, CONCAT('every ', INTERVAL_VALUE, ' ', INTERVAL_FIELD) AS schedule,
              STATUS = 'ENABLED' AS active, LAST_EXECUTED AS last_run_at
       FROM information_schema.EVENTS WHERE EVENT_SCHEMA = 'dbarchive'`,
    );
    const policies = await db.query(
      `SELECT p.name, CONCAT('every ', p.schedule_every, ' ', p.schedule_unit) AS schedule, p.enabled AS active,
              (SELECT MAX(r.started_at) FROM dbarchive.run_log r WHERE r.policy_id = p.id) AS last_run_at,
              (SELECT r.status FROM dbarchive.run_log r WHERE r.policy_id = p.id ORDER BY r.id DESC LIMIT 1) AS last_status
       FROM dbarchive.policy p WHERE p.schedule_every IS NOT NULL ORDER BY p.id`,
    );
    return {
      name: 'event_scheduler',
      enabled: event_scheduler === 'ON',
      jobs: [...events, ...policies].map((r) => ({
        name: r.name,
        schedule: r.schedule,
        active: Boolean(r.active),
        lastRunAt: r.last_run_at ?? null,
        lastStatus: r.last_status ?? null,
      })),
    };
  }
}
