import { Logger } from '@nestjs/common';
import pg from 'pg';
import type { ConnectionConfig, DbDriver } from './db-driver.js';

export class PgDriver implements DbDriver {
  readonly engine = 'postgres' as const;
  private readonly pool: pg.Pool;

  constructor(config: ConnectionConfig) {
    this.pool = new pg.Pool({
      host: config.host,
      port: config.port,
      database: config.database,
      user: config.username,
      password: config.password,
      ssl: config.ssl ? { rejectUnauthorized: false } : undefined,
      max: 4,
      connectionTimeoutMillis: 5000,
    });
    const logger = new Logger(`PgDriver:${config.host}/${config.database}`);
    this.pool.on('error', (err) =>
      logger.error(`Idle client error: ${err.message}`),
    );
  }

  async query<T = any>(sql: string, params: unknown[] = []): Promise<T[]> {
    const result = await this.pool.query(sql, params);
    return result.rows as T[];
  }

  // The simple query protocol accepts a whole script, including $$-quoted bodies.
  async runScript(script: string): Promise<void> {
    await this.pool.query(script);
  }

  close(): Promise<void> {
    return this.pool.end();
  }
}
