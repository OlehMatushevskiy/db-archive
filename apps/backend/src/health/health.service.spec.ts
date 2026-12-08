import { ServiceUnavailableException } from '@nestjs/common';
import type pg from 'pg';
import { HealthService } from './health.service.js';

describe('HealthService', () => {
  const makeService = (query: () => Promise<unknown>) =>
    new HealthService({ query } as unknown as pg.Pool);

  it('reports the database as up when the query succeeds', async () => {
    const service = makeService(() => Promise.resolve({ rows: [] }));

    await expect(service.check()).resolves.toEqual({
      status: 'ok',
      database: 'up',
    });
  });

  it('throws 503 when the database is unreachable', async () => {
    const service = makeService(() =>
      Promise.reject(new Error('connection refused')),
    );

    await expect(service.check()).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});
