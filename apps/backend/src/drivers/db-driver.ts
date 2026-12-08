import type { Engine } from '../common/engine.js';

export interface ConnectionConfig {
  engine: Engine;
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
  ssl: boolean;
}

export interface DbDriver {
  readonly engine: Engine;
  query<T = any>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Runs a multi-statement script (an archiver package file). */
  runScript(script: string): Promise<void>;
  close(): Promise<void>;
}
