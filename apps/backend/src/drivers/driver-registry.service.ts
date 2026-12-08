import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConnectionsRepository } from '../connections/connections.repository.js';
import type { ConnectionConfig, DbDriver } from './db-driver.js';
import { MySqlDriver } from './mysql.driver.js';
import { PgDriver } from './pg.driver.js';

export const createDriver = (config: ConnectionConfig): DbDriver =>
  config.engine === 'postgres' ? new PgDriver(config) : new MySqlDriver(config);

// One pool per connection, created on first use and dropped when the connection changes.
@Injectable()
export class DriverRegistry implements OnModuleDestroy {
  private readonly drivers = new Map<number, Promise<DbDriver>>();

  constructor(private readonly connections: ConnectionsRepository) {}

  get(connectionId: number): Promise<DbDriver> {
    let driver = this.drivers.get(connectionId);
    if (!driver) {
      driver = this.connections.findWithSecret(connectionId).then(createDriver);
      void driver.catch(() => this.drivers.delete(connectionId));
      this.drivers.set(connectionId, driver);
    }
    return driver;
  }

  async invalidate(connectionId: number): Promise<void> {
    const driver = this.drivers.get(connectionId);
    this.drivers.delete(connectionId);
    await (await driver?.catch(() => undefined))?.close();
  }

  async onModuleDestroy() {
    const drivers = await Promise.allSettled(this.drivers.values());
    this.drivers.clear();
    await Promise.allSettled(
      drivers.flatMap((d) =>
        d.status === 'fulfilled' ? [d.value.close()] : [],
      ),
    );
  }
}
