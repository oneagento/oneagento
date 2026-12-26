export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): Logger;
}

export interface LogRecord {
  level: LogLevel;
  msg: string;
  time: number;
  [key: string]: unknown;
}

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

/**
 * Logger over a sink function. The real sinks (JSON stdout, pretty console, files) plug in
 * here. Pass a function as `level` to change it while running; it is given the logger's
 * bindings (`plugin`, `subsystem`, …) so levels can differ per subsystem.
 */
export function createLogger(sink: (record: LogRecord) => void, level: LogLevel | ((bindings: Record<string, unknown>) => LogLevel) = 'info', bindings: Record<string, unknown> = {}): Logger {
  const current = typeof level === 'function' ? () => level(bindings) : () => level;
  const emit = (lvl: LogLevel) => (msg: string, fields?: Record<string, unknown>) => {
    if (ORDER[lvl] < ORDER[current()]) return;
    sink({ ...bindings, ...fields, level: lvl, msg, time: Date.now() });
  };
  return {
    debug: emit('debug'),
    info: emit('info'),
    warn: emit('warn'),
    error: emit('error'),
    child: (extra) => createLogger(sink, level, { ...bindings, ...extra }),
  };
}

export const silentLogger: Logger = createLogger(() => undefined);

/** Collects records in memory; for tests. */
export function memoryLogger(level: LogLevel = 'debug'): { logger: Logger; records: LogRecord[] } {
  const records: LogRecord[] = [];
  return { logger: createLogger((r) => records.push(r), level), records };
}
