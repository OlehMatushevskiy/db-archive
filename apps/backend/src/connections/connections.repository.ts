import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import pg from 'pg';
import { CryptoService } from '../common/crypto.service.js';
import { PG_POOL } from '../database/database.constants.js';
import type { ConnectionConfig } from '../drivers/db-driver.js';
import type {
  ConnectionDto,
  CreateConnectionDto,
  UpdateConnectionDto,
} from './connection.dto.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS connections (
    id serial PRIMARY KEY,
    name text NOT NULL UNIQUE,
    engine text NOT NULL CHECK (engine IN ('postgres', 'mysql')),
    host text NOT NULL,
    port integer NOT NULL,
    database text NOT NULL,
    username text NOT NULL,
    password_enc text NOT NULL,
    ssl boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now()
)`;

const PUBLIC_COLUMNS =
  'id, name, engine, host, port, database, username, ssl, created_at';

const UPDATABLE: Record<string, string> = {
  name: 'name',
  engine: 'engine',
  host: 'host',
  port: 'port',
  database: 'database',
  username: 'username',
  ssl: 'ssl',
};

interface ConnectionRow {
  id: number;
  name: string;
  engine: ConnectionDto['engine'];
  host: string;
  port: number;
  database: string;
  username: string;
  ssl: boolean;
  created_at: Date;
  password_enc?: string;
}

const toDto = (row: ConnectionRow): ConnectionDto => ({
  id: row.id,
  name: row.name,
  engine: row.engine,
  host: row.host,
  port: row.port,
  database: row.database,
  username: row.username,
  ssl: row.ssl,
  createdAt: row.created_at,
});

@Injectable()
export class ConnectionsRepository implements OnModuleInit {
  private readonly logger = new Logger(ConnectionsRepository.name);

  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    private readonly crypto: CryptoService,
    private readonly config: ConfigService,
  ) {}

  async onModuleInit() {
    await this.pool.query(SCHEMA);
    await this.seedLocalConnections();
  }

  async list(): Promise<ConnectionDto[]> {
    const { rows } = await this.pool.query<ConnectionRow>(
      `SELECT ${PUBLIC_COLUMNS} FROM connections ORDER BY id`,
    );
    return rows.map(toDto);
  }

  async find(id: number): Promise<ConnectionDto> {
    return toDto(await this.findRow(id));
  }

  async findWithSecret(id: number): Promise<ConnectionConfig> {
    const row = await this.findRow(id);
    return {
      engine: row.engine,
      host: row.host,
      port: row.port,
      database: row.database,
      username: row.username,
      password: this.crypto.decrypt(row.password_enc!),
      ssl: row.ssl,
    };
  }

  async create(input: CreateConnectionDto): Promise<ConnectionDto> {
    const { rows } = await this.pool.query<ConnectionRow>(
      `INSERT INTO connections (name, engine, host, port, database, username, password_enc, ssl)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING ${PUBLIC_COLUMNS}`,
      [
        input.name,
        input.engine,
        input.host,
        input.port,
        input.database,
        input.username,
        this.crypto.encrypt(input.password),
        input.ssl ?? false,
      ],
    );
    return toDto(rows[0]);
  }

  async update(id: number, patch: UpdateConnectionDto): Promise<ConnectionDto> {
    const sets: string[] = [];
    const values: unknown[] = [];
    for (const [field, column] of Object.entries(UPDATABLE)) {
      const value = patch[field as keyof UpdateConnectionDto];
      if (value !== undefined) {
        values.push(value);
        sets.push(`${column} = $${values.length}`);
      }
    }
    if (patch.password !== undefined) {
      values.push(this.crypto.encrypt(patch.password));
      sets.push(`password_enc = $${values.length}`);
    }
    if (sets.length === 0) {
      return this.find(id);
    }

    values.push(id);
    const { rows } = await this.pool.query<ConnectionRow>(
      `UPDATE connections SET ${sets.join(', ')} WHERE id = $${values.length} RETURNING ${PUBLIC_COLUMNS}`,
      values,
    );
    if (rows.length === 0) {
      throw new NotFoundException(`Connection ${id} not found`);
    }
    return toDto(rows[0]);
  }

  async remove(id: number): Promise<void> {
    const { rowCount } = await this.pool.query(
      'DELETE FROM connections WHERE id = $1',
      [id],
    );
    if (rowCount === 0) {
      throw new NotFoundException(`Connection ${id} not found`);
    }
  }

  private async findRow(id: number): Promise<ConnectionRow> {
    const { rows } = await this.pool.query<ConnectionRow>(
      `SELECT ${PUBLIC_COLUMNS}, password_enc FROM connections WHERE id = $1`,
      [id],
    );
    if (rows.length === 0) {
      throw new NotFoundException(`Connection ${id} not found`);
    }
    return rows[0];
  }

  // The docker-compose databases are registered as ordinary connections on first start.
  private async seedLocalConnections() {
    const { rows } = await this.pool.query<{ count: string }>(
      'SELECT count(*) FROM connections',
    );
    if (Number(rows[0].count) > 0) {
      return;
    }

    const env = (key: string) => this.config.get<string>(key);
    const seeds: CreateConnectionDto[] = [];
    if (env('PG_USER') && env('PG_DB')) {
      seeds.push({
        name: 'Local PostgreSQL',
        engine: 'postgres',
        host: env('PG_HOST') ?? 'localhost',
        port: Number(env('PG_PORT') ?? 5432),
        database: env('PG_DB')!,
        username: env('PG_USER')!,
        password: env('PG_PASSWORD') ?? '',
      });
    }
    if (env('MYSQL_USER') && env('MYSQL_DB')) {
      seeds.push({
        name: 'Local MySQL',
        engine: 'mysql',
        host: env('MYSQL_HOST') ?? 'localhost',
        port: Number(env('MYSQL_PORT') ?? 3306),
        database: env('MYSQL_DB')!,
        username: env('MYSQL_USER')!,
        password: env('MYSQL_PASSWORD') ?? '',
        // MySQL 8.4 authenticates with caching_sha2_password, which needs TLS
        // (the official image enables it with a self-signed certificate).
        ssl: true,
      });
    }
    for (const seed of seeds) {
      await this.create(seed);
      this.logger.log(`Registered connection "${seed.name}"`);
    }
  }
}
