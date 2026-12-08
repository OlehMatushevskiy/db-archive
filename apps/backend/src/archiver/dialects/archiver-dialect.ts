import type { DbDriver } from '../../drivers/db-driver.js';
import type {
  AgeBucketDto,
  CapabilitiesDto,
  ChildTableDto,
  CreatePolicyDto,
  PolicyDto,
  PreviewDto,
  RunDto,
  ScheduleDto,
  SchedulerStatusDto,
  TableInfoDto,
  UpdatePolicyDto,
} from '../archiver.dto.js';

/**
 * Everything engine-specific about the in-database archiver. The archiving itself
 * runs inside the database; a dialect only talks to the package installed there.
 */
export interface ArchiverDialect {
  version(db: DbDriver): Promise<string>;
  capabilities(db: DbDriver, bundledVersion: string): Promise<CapabilitiesDto>;
  /** Engine setup that must happen before the package files are applied. */
  prepareInstall(db: DbDriver): Promise<void>;

  listTables(db: DbDriver): Promise<TableInfoDto[]>;
  ageHistogram(
    db: DbDriver,
    table: TableInfoDto,
    column: string,
  ): Promise<AgeBucketDto[]>;

  listPolicies(db: DbDriver): Promise<PolicyDto[]>;
  getPolicy(db: DbDriver, id: number): Promise<PolicyDto | null>;
  createPolicy(db: DbDriver, input: CreatePolicyDto): Promise<PolicyDto>;
  updatePolicy(db: DbDriver, id: number, patch: UpdatePolicyDto): Promise<void>;
  deletePolicy(db: DbDriver, id: number): Promise<void>;
  schedule(db: DbDriver, id: number, schedule: ScheduleDto): Promise<void>;
  unschedule(db: DbDriver, id: number): Promise<void>;
  preview(db: DbDriver, id: number): Promise<PreviewDto>;
  /** Resolves when the in-database run finishes. */
  run(db: DbDriver, id: number, maxBatches?: number): Promise<void>;
  /** Returns the rows of one successful run to the source tables; throws if it cannot. */
  restore(db: DbDriver, runId: number): Promise<void>;

  listRuns(
    db: DbDriver,
    policyId: number | undefined,
    limit: number,
  ): Promise<RunDto[]>;
  schedulerStatus(db: DbDriver): Promise<SchedulerStatusDto>;
}

// Policy children are stored with snake_case keys inside the database.
interface StoredChild {
  table: string;
  columns: string[];
  ref_columns: string[];
  key_columns?: string[];
}

export const childrenToStored = (children: ChildTableDto[]): StoredChild[] =>
  children.map((c) => ({
    table: c.table,
    columns: c.columns,
    ref_columns: c.refColumns,
    key_columns: c.keyColumns ?? ['id'],
  }));

export const childrenFromStored = (children: StoredChild[]): ChildTableDto[] =>
  children.map((c) => ({
    table: c.table,
    columns: c.columns,
    refColumns: c.ref_columns,
    keyColumns: c.key_columns ?? ['id'],
  }));

export const toNumber = (value: unknown): number => Number(value ?? 0);
export const toNullableNumber = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value);

/** Maps an UpdatePolicyDto onto stored column names; JSON columns are serialized. */
export function policyPatchColumns(
  patch: UpdatePolicyDto,
): [string, unknown][] {
  const columns: [string, unknown][] = [];
  if (patch.name !== undefined) columns.push(['name', patch.name]);
  if (patch.sourceTable !== undefined)
    columns.push(['source_table', patch.sourceTable]);
  if (patch.dateColumn !== undefined)
    columns.push(['date_column', patch.dateColumn]);
  if (patch.keyColumns !== undefined)
    columns.push(['key_columns', patch.keyColumns]);
  if (patch.method !== undefined) columns.push(['method', patch.method]);
  if (patch.params !== undefined)
    columns.push(['params', JSON.stringify(patch.params)]);
  if (patch.batchSize !== undefined)
    columns.push(['batch_size', patch.batchSize]);
  if (patch.children !== undefined)
    columns.push([
      'children',
      JSON.stringify(childrenToStored(patch.children)),
    ]);
  return columns;
}
