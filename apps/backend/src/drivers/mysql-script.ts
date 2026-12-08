const DELIMITER_DIRECTIVE = /^\s*DELIMITER\s+(\S+)\s*$/i;

const hasCode = (text: string) =>
  text
    .split('\n')
    .some((line) => line.trim() !== '' && !line.trim().startsWith('--'));

/**
 * Splits a mysql-client style script into statements. DELIMITER is a client
 * command, not SQL, so drivers cannot send such scripts as they are.
 */
export function splitMysqlScript(script: string): string[] {
  const statements: string[] = [];
  let delimiter = ';';
  let buffer: string[] = [];

  for (const line of script.split(/\r?\n/)) {
    const directive = DELIMITER_DIRECTIVE.exec(line);
    if (directive) {
      delimiter = directive[1];
      continue;
    }

    buffer.push(line);
    const trimmed = line.trimEnd();
    if (!trimmed.trimStart().startsWith('--') && trimmed.endsWith(delimiter)) {
      const text = buffer.join('\n').trimEnd();
      const statement = text.slice(0, text.length - delimiter.length).trim();
      if (hasCode(statement)) {
        statements.push(statement);
      }
      buffer = [];
    }
  }

  const rest = buffer.join('\n').trim();
  if (hasCode(rest)) {
    statements.push(rest);
  }
  return statements;
}
