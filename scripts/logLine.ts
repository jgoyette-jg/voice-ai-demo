/**
 * How `pnpm dev` shows a worker's log line on the console. Agent workers log JSON (pino): debug and info
 * are hidden, warnings and errors are shown as their level, message and error, never cut off before the
 * message (the full line also goes to the log file). Plain lines are shown as they are.
 */
const LEVELS: Record<number, string> = { 40: 'WARN', 50: 'ERROR', 60: 'FATAL' };
/** Fields that say where a line came from; the rest of a JSON line is in the log file. */
const WHERE = ['room_id', 'jobID', 'participant', 'agent_name'] as const;
const STACK_LINES = 4;

export function consoleLine(line: string): string | null {
  if (!line.startsWith('{"level":')) return line;
  let entry: Record<string, unknown>;
  try {
    entry = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return line; // not JSON after all: show it whole
  }
  const level = Number(entry.level);
  if (level < 40) return null;
  const where = WHERE.filter((k) => entry[k] !== undefined).map((k) => `${k}=${String(entry[k])}`);
  const err = entry.err as { type?: string; message?: string; stack?: string } | undefined;
  const parts = [`${LEVELS[level] ?? `L${level}`} ${String(entry.msg ?? '(no message)')}`];
  if (where.length) parts.push(`(${where.join(' ')})`);
  if (err) {
    const stack = (err.stack ?? '').split('\n').slice(1, 1 + STACK_LINES).map((s) => s.trim());
    parts.push(`\n    ${err.type ?? 'Error'}: ${err.message ?? ''}${stack.length ? `\n    ${stack.join('\n    ')}` : ''}`);
  }
  return parts.join(' ');
}
