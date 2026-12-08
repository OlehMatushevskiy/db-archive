import { Global, Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import pg from 'pg';
import { PG_POOL } from './database.constants.js';

@Global()
@Module({
  providers: [
    {
      provide: PG_POOL,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const pool = new pg.Pool({
          host: config.getOrThrow<string>('PG_HOST'),
          port: Number(config.getOrThrow<string>('PG_PORT')),
          user: config.getOrThrow<string>('PG_USER'),
          password: config.getOrThrow<string>('PG_PASSWORD'),
          // The backend's own metadata (connections); archived databases are reached via DriverRegistry.
          database: config.getOrThrow<string>('META_DB'),
          max: 10,
        });

        // Idle clients emit 'error' when the server drops the connection
        // (e.g. Postgres restarts). Without a listener Node crashes the process.
        const logger = new Logger('DatabasePool');
        pool.on('error', (err) => {
          logger.error(`Idle client error: ${err.message}`);
        });

        return pool;
      },
    },
  ],
  exports: [PG_POOL],
})
export class DatabaseModule {}
