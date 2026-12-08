import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Reads the repository's .env (KEY=VALUE lines) without adding a dependency.
export function loadRootEnv(): Record<string, string> {
  const file = resolve(import.meta.dirname, '../../../../.env');
  const env: Record<string, string> = {};
  if (!existsSync(file)) return env;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (match && !line.trimStart().startsWith('#')) env[match[1]] = match[2];
  }
  return env;
}

export const ARCHIVER_DIR = (engine: 'postgres' | 'mysql') =>
  resolve(import.meta.dirname, `../../../../db/archiver/${engine}`);
