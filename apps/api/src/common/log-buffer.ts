export type LogLevel = 'log' | 'warn' | 'error' | 'debug' | 'verbose';

export type LogEntry = {
  ts: number;
  level: LogLevel;
  context: string;
  message: string;
};

const MAX_ENTRIES = 400;
const MAX_LENGTH = 1200;
const entries: LogEntry[] = [];

/** Redaksi rahasia saja: tanpa pemotongan/format ulang, untuk konsol operator. */
export function redactSecrets(value: string): string {
  return value
    .replace(/(bearer\s+)[^\s,;&"']+/gi, '$1[redacted]')
    .replace(
      /(password|passwd|secret|token|authorization|tiket|api[-_ ]?key|x-api-key|hmackey|hmac-key)([\w-]*["']?\s*[:=]\s*)[^\s,;&]+/gi,
      '$1$2[redacted]',
    );
}

export function redactLogText(value: string): string {
  return redactSecrets(value).replace(/\s+/g, ' ').slice(0, MAX_LENGTH);
}

function clean(value: string): string {
  return redactLogText(value);
}

/** Ring buffer log proses untuk pusat diagnostik; tidak menulis ke disk. */
export function pushLog(level: LogLevel, message: string, context = ''): void {
  entries.push({ ts: Date.now(), level, context: context.slice(0, 60), message: clean(message) });
  if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES);
}

export function recentLogs(limit = 40): LogEntry[] {
  const count = Math.max(1, Math.min(200, Math.floor(Number(limit) || 40)));
  return entries.slice(-count);
}
