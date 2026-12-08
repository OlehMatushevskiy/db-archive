import mysql from 'mysql2/promise';
import type { ConnectionConfig, DbDriver } from './db-driver.js';
import { splitMysqlScript } from './mysql-script.js';

export class MySqlDriver implements DbDriver {
  readonly engine = 'mysql' as const;
  private readonly pool: mysql.Pool;

  constructor(config: ConnectionConfig) {
    this.pool = mysql.createPool({
      host: config.host,
      port: config.port,
      database: config.database,
      user: config.username,
      password: config.password,
      ssl: config.ssl ? { rejectUnauthorized: false } : undefined,
      connectionLimit: 4,
      connectTimeout: 5000,
      timezone: 'Z',
    });
    // information_schema.TABLES sizes are cached for 24 h by default; the panel shows live values.
    this.pool.pool.on('connection', (connection) => {
      connection.query('SET SESSION information_schema_stats_expiry = 0');
    });
  }

  async query<T = any>(sql: string, params: unknown[] = []): Promise<T[]> {
    const [rows] = await this.pool.query(sql, params);
    return rows as T[];
  }

  async runScript(script: string): Promise<void> {
    const connection = await this.pool.getConnection();
    try {
      for (const statement of splitMysqlScript(script)) {
        await connection.query(statement);
      }
    } finally {
      connection.release();
    }
  }

  close(): Promise<void> {
    return this.pool.end();
  }
}
