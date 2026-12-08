import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayNotEmpty,
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Min,
  ValidateNested,
} from 'class-validator';
import { ENGINES, type Engine } from '../common/engine.js';

export const METHODS = ['ttl', 'partition', 'cold_score'] as const;
export const INTERVAL_UNITS = [
  'SECOND',
  'MINUTE',
  'HOUR',
  'DAY',
  'WEEK',
  'MONTH',
] as const;
const QUALIFIED_TABLE = /^[A-Za-z0-9_$]+\.[A-Za-z0-9_$]+$/;

// Capabilities

export class SchedulerCapabilityDto {
  @ApiProperty({ enum: ['pg_cron', 'event_scheduler'] }) name:
    'pg_cron' | 'event_scheduler';
  @ApiProperty({ description: 'The scheduler can be used on this server' })
  available: boolean;
  @ApiProperty({ description: 'The scheduler is enabled for this database' })
  enabled: boolean;
  @ApiPropertyOptional({ type: String, nullable: true }) version: string | null;
}

export class ArchiverStatusDto {
  @ApiProperty() installed: boolean;
  @ApiPropertyOptional({ type: String, nullable: true }) version: string | null;
  @ApiProperty({ description: 'Package version bundled with this backend' })
  bundledVersion: string;
}

export class CapabilitiesDto {
  @ApiProperty({ enum: ENGINES }) engine: Engine;
  @ApiProperty() version: string;
  @ApiProperty() database: string;
  @ApiProperty({ type: SchedulerCapabilityDto })
  scheduler: SchedulerCapabilityDto;
  @ApiProperty({
    description: 'The database can write archives to S3 by itself',
  })
  s3Export: boolean;
  @ApiProperty({ type: ArchiverStatusDto }) archiver: ArchiverStatusDto;
  @ApiProperty({ type: [String] }) warnings: string[];
}

export class InstallResultDto {
  @ApiProperty() version: string;
  @ApiProperty({ type: [String] }) files: string[];
}

// Tables

export class TableInfoDto {
  @ApiProperty() schema: string;
  @ApiProperty() name: string;
  @ApiProperty({ example: 'public.orders' }) fullName: string;
  @ApiProperty({ description: 'Planner estimate' }) rowEstimate: number;
  @ApiProperty() totalBytes: number;
  @ApiProperty() partitioned: boolean;
  @ApiProperty() partitions: number;
  @ApiProperty({ type: [String] }) dateColumns: string[];
  @ApiProperty({ description: 'Table lives in the archive schema' })
  isArchive: boolean;
}

export class AgeBucketDto {
  @ApiProperty({ example: '2025-01-01' }) month: string;
  @ApiProperty() rows: number;
}

// Policies

export class ChildTableDto {
  @ApiProperty({ example: 'public.order_items' })
  @Matches(QUALIFIED_TABLE, { message: 'table must be schema.table' })
  table: string;

  @ApiProperty({
    type: [String],
    example: ['order_id', 'order_created_at'],
    description: 'FK columns in the child',
  })
  @IsArray()
  @ArrayNotEmpty()
  @IsString({ each: true })
  columns: string[];

  @ApiProperty({
    type: [String],
    example: ['id', 'created_at'],
    description: 'Referenced key in the parent',
  })
  @IsArray()
  @ArrayNotEmpty()
  @IsString({ each: true })
  refColumns: string[];

  @ApiPropertyOptional({ type: [String], default: ['id'] })
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @IsString({ each: true })
  keyColumns?: string[];
}

export class CreatePolicyDto {
  @ApiProperty({ example: 'orders-ttl-365' })
  @IsString()
  @IsNotEmpty()
  name: string;

  @ApiProperty({ example: 'public.orders' })
  @Matches(QUALIFIED_TABLE, { message: 'sourceTable must be schema.table' })
  sourceTable: string;

  @ApiProperty({ example: 'created_at' })
  @IsString()
  @IsNotEmpty()
  dateColumn: string;

  @ApiPropertyOptional({
    type: [String],
    default: ['id'],
    example: ['id', 'created_at'],
  })
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @IsString({ each: true })
  keyColumns?: string[];

  @ApiProperty({ enum: METHODS, example: 'ttl' })
  @IsIn(METHODS)
  method: (typeof METHODS)[number];

  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    example: { days: 365 },
  })
  @IsObject()
  params: Record<string, unknown>;

  @ApiPropertyOptional({ default: 10000 })
  @IsOptional()
  @IsInt()
  @Min(1)
  batchSize?: number;

  @ApiPropertyOptional({ type: [ChildTableDto], default: [] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ChildTableDto)
  children?: ChildTableDto[];
}

export class UpdatePolicyDto extends PartialType(CreatePolicyDto) {}

export class PolicyDto {
  @ApiProperty() id: number;
  @ApiProperty() name: string;
  @ApiProperty() sourceTable: string;
  @ApiProperty() dateColumn: string;
  @ApiProperty({ type: [String] }) keyColumns: string[];
  @ApiProperty({ enum: METHODS }) method: string;
  @ApiProperty({ type: 'object', additionalProperties: true }) params: Record<
    string,
    unknown
  >;
  @ApiProperty() batchSize: number;
  @ApiProperty({ type: [ChildTableDto] }) children: ChildTableDto[];
  @ApiProperty({ enum: ['table', 's3'] }) target: string;
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    example: '0 3 * * *',
    description: 'cron expression (PostgreSQL) or "every N UNIT" (MySQL)',
  })
  schedule: string | null;
  @ApiProperty() enabled: boolean;
  @ApiPropertyOptional({
    type: Date,
    nullable: true,
    description: 'MySQL only: next run of the in-database ticker',
  })
  nextRunAt: Date | null;
  @ApiProperty() createdAt: Date;
}

export class ScheduleDto {
  @ApiPropertyOptional({
    example: '0 3 * * *',
    description: 'PostgreSQL (pg_cron): cron expression or "N seconds"',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  cron?: string;

  @ApiPropertyOptional({
    example: 1,
    description: 'MySQL (Event Scheduler): interval length',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  every?: number;

  @ApiPropertyOptional({
    enum: INTERVAL_UNITS,
    description: 'MySQL (Event Scheduler): interval unit',
  })
  @IsOptional()
  @IsIn(INTERVAL_UNITS)
  unit?: (typeof INTERVAL_UNITS)[number];
}

export class PreviewDto {
  @ApiProperty() rowsToArchive: number;
  @ApiProperty() childRowsToArchive: number;
  @ApiProperty() approxBytes: number;
}

export class RunRequestDto {
  @ApiPropertyOptional({ description: 'Stop after this many batches' })
  @IsOptional()
  @IsInt()
  @Min(1)
  maxBatches?: number;
}

export class RunStartedDto {
  @ApiProperty() started: boolean;
}

export class RestoreResultDto {
  @ApiProperty() restored: boolean;
}

// Runs

export class RunDto {
  @ApiProperty() id: number;
  @ApiPropertyOptional({ type: Number, nullable: true }) policyId:
    number | null;
  @ApiProperty() policyName: string;
  @ApiProperty() method: string;
  @ApiProperty() startedAt: Date;
  @ApiPropertyOptional({ type: Date, nullable: true }) finishedAt: Date | null;
  @ApiProperty({
    enum: ['running', 'success', 'failed', 'checksum_mismatch', 'skipped'],
  })
  status: string;
  @ApiProperty() batches: number;
  @ApiProperty() rowsArchived: number;
  @ApiProperty() childRowsArchived: number;
  @ApiProperty() rowsDeleted: number;
  @ApiPropertyOptional({ type: String, nullable: true }) error: string | null;
  @ApiPropertyOptional({ type: Number, nullable: true }) durationMs:
    number | null;
  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    description: 'Id of the restore run that returned this run\'s rows, if any',
  })
  restoredByRunId: number | null;
}

export class SchedulerJobDto {
  @ApiProperty() name: string;
  @ApiProperty({ example: '0 3 * * *' }) schedule: string;
  @ApiProperty() active: boolean;
  @ApiPropertyOptional({ type: Date, nullable: true }) lastRunAt: Date | null;
  @ApiPropertyOptional({ type: String, nullable: true }) lastStatus:
    string | null;
}

export class SchedulerStatusDto {
  @ApiProperty({ enum: ['pg_cron', 'event_scheduler'] }) name: string;
  @ApiProperty() enabled: boolean;
  @ApiProperty({ type: [SchedulerJobDto] }) jobs: SchedulerJobDto[];
}

export class RunsQueryDto {
  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  policyId?: number;

  @ApiPropertyOptional({ default: 50 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  limit?: number;
}

export class AgeQueryDto {
  @ApiProperty({ example: 'created_at' })
  @IsString()
  @IsNotEmpty()
  column: string;
}
