import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { splitMysqlScript } from './mysql-script.js';

describe('splitMysqlScript', () => {
  it('splits on semicolons by default', () => {
    expect(splitMysqlScript('SELECT 1;\nSELECT 2;')).toEqual([
      'SELECT 1',
      'SELECT 2',
    ]);
  });

  it('keeps procedure bodies whole under a custom delimiter', () => {
    const script = [
      'DELIMITER $$',
      'CREATE PROCEDURE p()',
      'BEGIN',
      '    SELECT 1;',
      '    SELECT 2;',
      'END$$',
      'DELIMITER ;',
      'CALL p();',
    ].join('\n');

    expect(splitMysqlScript(script)).toEqual([
      'CREATE PROCEDURE p()\nBEGIN\n    SELECT 1;\n    SELECT 2;\nEND',
      'CALL p()',
    ]);
  });

  it('ignores comment-only chunks and semicolons in comment lines', () => {
    expect(
      splitMysqlScript('-- header;\n-- more\nSELECT 1;\n-- trailing'),
    ).toEqual(['-- header;\n-- more\nSELECT 1']);
  });

  it('splits the bundled MySQL archiver package', () => {
    const file = resolve(
      import.meta.dirname,
      '../../../../db/archiver/mysql/090_schedule.sql',
    );
    const statements = splitMysqlScript(readFileSync(file, 'utf8'));

    expect(
      statements.some((s) =>
        s.startsWith('DROP PROCEDURE IF EXISTS dbarchive.tick'),
      ),
    ).toBe(true);
    expect(statements.at(-1)).toMatch(
      /^CREATE EVENT dbarchive\.scheduler_tick/,
    );
    expect(statements.every((s) => !s.includes('DELIMITER'))).toBe(true);
  });
});
