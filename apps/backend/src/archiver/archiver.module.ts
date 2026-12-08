import { Module } from '@nestjs/common';
import { ConnectionsModule } from '../connections/connections.module.js';
import {
  InstallerController,
  PoliciesController,
  RunsController,
  TablesController,
} from './archiver.controllers.js';
import { ArchiverService } from './archiver.service.js';

@Module({
  imports: [ConnectionsModule],
  controllers: [
    InstallerController,
    TablesController,
    PoliciesController,
    RunsController,
  ],
  providers: [ArchiverService],
})
export class ArchiverModule {}
