import type { Engine } from '../../common/engine.js';
import type { ArchiverDialect } from './archiver-dialect.js';
import { MySqlDialect } from './mysql.dialect.js';
import { PgDialect } from './pg.dialect.js';

const dialects: Record<Engine, ArchiverDialect> = {
  postgres: new PgDialect(),
  mysql: new MySqlDialect(),
};

export const dialectFor = (engine: Engine): ArchiverDialect => dialects[engine];
