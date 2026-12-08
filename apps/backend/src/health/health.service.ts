import {
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import pg from 'pg';
import { PG_POOL } from '../database/database.constants.js';

@Injectable()
export class HealthService {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  async check() {
    try {
      await this.pool.query('SELECT 1');
      return { status: 'ok', database: 'up' };
    } catch {
      throw new ServiceUnavailableException({
        status: 'error',
        database: 'down',
      });
    }
  }
}
