/**
 * Structured JSON logging to stderr. stdout is reserved for protocol traffic (MCP stdio).
 */
type Level = 'debug' | 'info' | 'warn' | 'error';
const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = (): number => order[(process.env.ABR_LOG_LEVEL as Level) || 'info'] ?? 20;

export function log(level: Level, msg: string, fields: Record<string, unknown> = {}): void {
  if (order[level] < threshold()) return;
  // Fields cannot overwrite ts, level or msg (a field named "level" once masked the log level).
  const line = JSON.stringify({ ...fields, ts: new Date().toISOString(), level, msg });
  process.stderr.write(line + '\n');
}

export const logger = {
  debug: (m: string, f?: Record<string, unknown>) => log('debug', m, f),
  info: (m: string, f?: Record<string, unknown>) => log('info', m, f),
  warn: (m: string, f?: Record<string, unknown>) => log('warn', m, f),
  error: (m: string, f?: Record<string, unknown>) => log('error', m, f),
};
