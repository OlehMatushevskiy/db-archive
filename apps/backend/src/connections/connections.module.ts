import { Module } from '@nestjs/common';
import { CryptoService } from '../common/crypto.service.js';
import { DriverRegistry } from '../drivers/driver-registry.service.js';
import { ConnectionsController } from './connections.controller.js';
import { ConnectionsRepository } from './connections.repository.js';
import { ConnectionsService } from './connections.service.js';

@Module({
  controllers: [ConnectionsController],
  providers: [
    CryptoService,
    ConnectionsRepository,
    ConnectionsService,
    DriverRegistry,
  ],
  exports: [DriverRegistry],
})
export class ConnectionsModule {}
