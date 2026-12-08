import { Injectable } from '@nestjs/common';
import { dialectFor } from '../archiver/dialects/index.js';
import { DriverRegistry } from '../drivers/driver-registry.service.js';
import type {
  ConnectionDto,
  ConnectionTestDto,
  CreateConnectionDto,
  UpdateConnectionDto,
} from './connection.dto.js';
import { ConnectionsRepository } from './connections.repository.js';

@Injectable()
export class ConnectionsService {
  constructor(
    private readonly repository: ConnectionsRepository,
    private readonly drivers: DriverRegistry,
  ) {}

  list(): Promise<ConnectionDto[]> {
    return this.repository.list();
  }

  find(id: number): Promise<ConnectionDto> {
    return this.repository.find(id);
  }

  create(input: CreateConnectionDto): Promise<ConnectionDto> {
    return this.repository.create(input);
  }

  async update(id: number, patch: UpdateConnectionDto): Promise<ConnectionDto> {
    const updated = await this.repository.update(id, patch);
    await this.drivers.invalidate(id);
    return updated;
  }

  async remove(id: number): Promise<void> {
    await this.repository.remove(id);
    await this.drivers.invalidate(id);
  }

  async test(id: number): Promise<ConnectionTestDto> {
    const db = await this.drivers.get(id);
    const started = performance.now();
    const version = await dialectFor(db.engine).version(db);
    return {
      ok: true,
      version,
      latencyMs: Math.round(performance.now() - started),
    };
  }
}
