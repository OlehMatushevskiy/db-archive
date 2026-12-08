import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ArchiverModule } from './archiver/archiver.module.js';
import { ConnectionsModule } from './connections/connections.module.js';
import { DatabaseModule } from './database/database.module.js';
import { HealthModule } from './health/health.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, envFilePath: '../../.env' }),
    DatabaseModule,
    HealthModule,
    ConnectionsModule,
    ArchiverModule,
  ],
})
export class AppModule {}
