import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Engine } from '../common/engine.js';
import { DriverRegistry } from '../drivers/driver-registry.service.js';
import type {
  AgeBucketDto,
  CapabilitiesDto,
  CreatePolicyDto,
  InstallResultDto,
  PolicyDto,
  PreviewDto,
  RestoreResultDto,
  RunDto,
  RunStartedDto,
  ScheduleDto,
  SchedulerStatusDto,
  TableInfoDto,
  UpdatePolicyDto,
} from './archiver.dto.js';
import { dialectFor } from './dialects/index.js';

@Injectable()
export class ArchiverService {
  private readonly logger = new Logger(ArchiverService.name);
  private readonly packageDir: string;

  constructor(
    private readonly drivers: DriverRegistry,
    config: ConfigService,
  ) {
    this.packageDir =
      config.get<string>('ARCHIVER_SQL_DIR') ??
      resolve(process.cwd(), '../../db/archiver');
  }

  // Package

  async capabilities(connectionId: number): Promise<CapabilitiesDto> {
    const { db, dialect } = await this.target(connectionId);
    const files = await this.packageFiles(db.engine);
    return dialect.capabilities(db, this.packageVersion(files));
  }

  async install(connectionId: number): Promise<InstallResultDto> {
    const { db, dialect } = await this.target(connectionId);
    const files = await this.packageFiles(db.engine);
    await dialect.prepareInstall(db);
    for (const file of files) {
      await db.runScript(file.sql);
    }
    return {
      version: this.packageVersion(files),
      files: files.map((f) => f.name),
    };
  }

  // Tables

  async tables(connectionId: number): Promise<TableInfoDto[]> {
    const { db, dialect } = await this.target(connectionId);
    return dialect.listTables(db);
  }

  // Identifiers are checked against the catalog before they reach any SQL text.
  async ageHistogram(
    connectionId: number,
    fullName: string,
    column: string,
  ): Promise<AgeBucketDto[]> {
    const { db, dialect } = await this.target(connectionId);
    const table = (await dialect.listTables(db)).find(
      (t) => t.fullName === fullName,
    );
    if (!table) {
      throw new NotFoundException(`Table ${fullName} not found`);
    }
    if (!table.dateColumns.includes(column)) {
      throw new BadRequestException(
        `${column} is not a date column of ${fullName}`,
      );
    }
    return dialect.ageHistogram(db, table, column);
  }

  // Policies

  async policies(connectionId: number): Promise<PolicyDto[]> {
    const { db, dialect } = await this.target(connectionId);
    return dialect.listPolicies(db);
  }

  async policy(connectionId: number, policyId: number): Promise<PolicyDto> {
    const { db, dialect } = await this.target(connectionId);
    return this.requirePolicy(await dialect.getPolicy(db, policyId), policyId);
  }

  async createPolicy(
    connectionId: number,
    input: CreatePolicyDto,
  ): Promise<PolicyDto> {
    const { db, dialect } = await this.target(connectionId);
    return dialect.createPolicy(db, input);
  }

  async updatePolicy(
    connectionId: number,
    policyId: number,
    patch: UpdatePolicyDto,
  ): Promise<PolicyDto> {
    const { db, dialect } = await this.target(connectionId);
    this.requirePolicy(await dialect.getPolicy(db, policyId), policyId);
    await dialect.updatePolicy(db, policyId, patch);
    return this.requirePolicy(await dialect.getPolicy(db, policyId), policyId);
  }

  async deletePolicy(connectionId: number, policyId: number): Promise<void> {
    const { db, dialect } = await this.target(connectionId);
    this.requirePolicy(await dialect.getPolicy(db, policyId), policyId);
    await dialect.deletePolicy(db, policyId);
  }

  async schedule(
    connectionId: number,
    policyId: number,
    schedule: ScheduleDto,
  ): Promise<PolicyDto> {
    const { db, dialect } = await this.target(connectionId);
    this.requirePolicy(await dialect.getPolicy(db, policyId), policyId);
    await dialect.schedule(db, policyId, schedule);
    return this.requirePolicy(await dialect.getPolicy(db, policyId), policyId);
  }

  async unschedule(connectionId: number, policyId: number): Promise<PolicyDto> {
    const { db, dialect } = await this.target(connectionId);
    this.requirePolicy(await dialect.getPolicy(db, policyId), policyId);
    await dialect.unschedule(db, policyId);
    return this.requirePolicy(await dialect.getPolicy(db, policyId), policyId);
  }

  async preview(connectionId: number, policyId: number): Promise<PreviewDto> {
    const { db, dialect } = await this.target(connectionId);
    this.requirePolicy(await dialect.getPolicy(db, policyId), policyId);
    return dialect.preview(db, policyId);
  }

  // A run can take minutes; it is started here and its progress lands in run_log.
  async run(
    connectionId: number,
    policyId: number,
    maxBatches?: number,
  ): Promise<RunStartedDto> {
    const { db, dialect } = await this.target(connectionId);
    this.requirePolicy(await dialect.getPolicy(db, policyId), policyId);
    void dialect.run(db, policyId, maxBatches).catch((err: Error) => {
      this.logger.error(
        `Run of policy ${policyId} on connection ${connectionId} failed: ${err.message}`,
      );
    });
    return { started: true };
  }

  // Runs

  // Synchronous on purpose: the caller learns whether the rows came back, or why not.
  async restore(connectionId: number, runId: number): Promise<RestoreResultDto> {
    const { db, dialect } = await this.target(connectionId);
    await dialect.restore(db, runId);
    return { restored: true };
  }

  async runs(
    connectionId: number,
    policyId: number | undefined,
    limit = 50,
  ): Promise<RunDto[]> {
    const { db, dialect } = await this.target(connectionId);
    return dialect.listRuns(db, policyId, limit);
  }

  async scheduler(connectionId: number): Promise<SchedulerStatusDto> {
    const { db, dialect } = await this.target(connectionId);
    return dialect.schedulerStatus(db);
  }

  // Helpers

  private async target(connectionId: number) {
    const db = await this.drivers.get(connectionId);
    return { db, dialect: dialectFor(db.engine) };
  }

  private requirePolicy(policy: PolicyDto | null, policyId: number): PolicyDto {
    if (!policy) {
      throw new NotFoundException(`Policy ${policyId} not found`);
    }
    return policy;
  }

  private async packageFiles(engine: Engine) {
    const dir = join(this.packageDir, engine);
    const names = (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort();
    return Promise.all(
      names.map(async (name) => ({
        name,
        sql: await readFile(join(dir, name), 'utf8'),
      })),
    );
  }

  private packageVersion(files: { name: string; sql: string }[]): string {
    for (const file of files) {
      const match = /\('version',\s*'([^']+)'\)/.exec(file.sql);
      if (match) {
        return match[1];
      }
    }
    return 'unknown';
  }
}
