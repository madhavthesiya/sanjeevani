import { Logger, type LogFunctionFactory, type LogLevel } from 'graphile-worker'
import { REDACTED, redactText } from '../shared/redact.ts'

/**
 * graphile-worker's console logger prints `[scope] LEVEL: message` and drops the metadata every
 * task passes with it. On the server that left "security scan failed for repository" with no
 * repository and no error, and "graph_step invoking heal graph" with no run id. This logger keeps
 * the same prefix, so existing searches still match, and appends the metadata as one line of JSON
 * with secrets masked.
 */

/** A log line carries ids and a reason, not a run's state: longer metadata is cut here. */
export const MAX_LOG_META_CHARS = 2_000
const MAX_DEPTH = 6
const MAX_ITEMS = 50

/**
 * Credentials by name. Lease and session tokens are UUIDs, which no value shape in redactText
 * matches. Names are compared without `_` and `-`, so `lease_token` and `leaseToken` both count,
 * while counters such as `inputTokens` and keys such as `idempotencyKey` stay readable.
 */
function isSecretKey(key: string): boolean {
  const name = key.toLowerCase().replace(/[_-]/g, '')
  return (
    /(token|secret|password|passphrase)$/.test(name) ||
    name === 'authorization' ||
    name === 'cookie' ||
    name === 'apikey' ||
    name === 'privatekey'
  )
}

function isJobRow(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && 'task_identifier' in value
}

/** graphile-worker passes its whole job row, payload included; the id and attempt say enough. */
function jobSummary(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.id,
    task: row.task_identifier,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
  }
}

function loggable(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') return redactText(value)
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'function' || typeof value === 'symbol') return undefined
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value)) return '[circular]'
  if (depth >= MAX_DEPTH) return '[nested]'
  seen.add(value)
  try {
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString()
    }
    if (Array.isArray(value)) {
      const items = value.slice(0, MAX_ITEMS).map((item) => loggable(item, depth + 1, seen))
      return value.length > MAX_ITEMS ? [...items, `[${value.length - MAX_ITEMS} more]`] : items
    }
    const out: Record<string, unknown> = {}
    // An Error's name and message are not enumerable; its code or status are.
    if (value instanceof Error) {
      out.name = value.name
      out.message = redactText(value.message)
    }
    for (const [key, item] of Object.entries(value)) {
      out[key] = isSecretKey(key)
        ? REDACTED
        : key === 'job' && isJobRow(item)
          ? jobSummary(item)
          : loggable(item, depth + 1, seen)
    }
    return out
  } finally {
    // Only an object inside itself is circular; the same object twice side by side is not.
    seen.delete(value)
  }
}

/**
 * The metadata as compact JSON, or '' when there is none. graphile-worker's own "Completed task"
 * and "Failed task" lines carry the job row and the error their message already spells out, so
 * they print as before.
 */
export function formatLogMeta(meta: Readonly<Record<string, unknown>> | undefined): string {
  if (!meta || Object.keys(meta).length === 0) return ''
  if (isJobRow(meta.job) && (meta.success === true || meta.failure === true)) return ''
  let json: string | undefined
  try {
    json = JSON.stringify(loggable(meta, 0, new WeakSet()))
  } catch {
    return '{"meta":"[unserializable]"}'
  }
  if (json === undefined || json === '{}') return ''
  if (json.length <= MAX_LOG_META_CHARS) return json
  return `${json.slice(0, MAX_LOG_META_CHARS)}… (${json.length - MAX_LOG_META_CHARS} more characters)`
}

export type LogWriter = (level: LogLevel, line: string) => void

/** The console method graphile-worker's own logger uses for each level. */
const consoleWriter: LogWriter = (level, line) => {
  if (level === 'error') console.error(line)
  else if (level === 'warning') console.warn(line)
  else if (level === 'info') console.info(line)
  else console.log(line)
}

export function createWorkerLogFactory(
  options: { write?: LogWriter; debug?: boolean } = {},
): LogFunctionFactory {
  const write = options.write ?? consoleWriter
  // graphile-worker prints debug lines only when asked to, and so does this.
  const debug =
    options.debug ?? Boolean(process.env.GRAPHILE_LOGGER_DEBUG || process.env.GRAPHILE_WORKER_DEBUG)
  return (scope) => {
    const task = scope.taskIdentifier ? `: ${scope.taskIdentifier}` : ''
    const job = scope.jobId ? `{${scope.jobId}}` : ''
    const prefix = `[${scope.label || 'core'}${scope.workerId ? `(${scope.workerId}${task}${job})` : ''}]`
    return (level, message, meta) => {
      if (level === 'debug' && !debug) return
      const details = formatLogMeta(meta)
      const line = `${prefix} ${level.toUpperCase()}: ${redactText(message)}`
      write(level, details ? `${line} ${details}` : line)
    }
  }
}

/** The logger the worker hands graphile-worker, so every task's metadata reaches the log. */
export function createWorkerLogger(options?: { write?: LogWriter; debug?: boolean }): Logger {
  return new Logger(createWorkerLogFactory(options))
}
