import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  createWorkerLogger,
  formatLogMeta,
  MAX_LOG_META_CHARS,
  type LogWriter,
} from '../../server/worker/logger.ts'

function capture(debug = false) {
  const lines: { level: string; line: string }[] = []
  const write: LogWriter = (level, line) => lines.push({ level, line })
  return { lines, logger: createWorkerLogger({ write, debug }) }
}

/** The scope graphile-worker gives a task's helpers.logger. */
const jobScope = {
  label: 'job',
  workerId: 'worker-1',
  taskIdentifier: 'security_scan',
  jobId: '42',
}

describe('worker logger', () => {
  it('prints the repository and error a failed scan passes, after the usual prefix', () => {
    const { lines, logger } = capture()
    logger.scope(jobScope).info('security scan failed for repository', {
      repositoryId: 'repo-1',
      error: 'GitHub GET /repos/acme/demo/branches/main failed: 403',
    })
    assert.deepEqual(lines, [
      {
        level: 'info',
        line:
          '[job(worker-1: security_scan{42})] INFO: security scan failed for repository ' +
          '{"repositoryId":"repo-1","error":"GitHub GET /repos/acme/demo/branches/main failed: 403"}',
      },
    ])
  })

  it('prints a line without metadata exactly as graphile-worker did', () => {
    const { lines, logger } = capture()
    logger.scope({ label: 'worker', workerId: 'worker-1' }).info('Worker connected')
    logger.info('starting')
    assert.deepEqual(
      lines.map((entry) => entry.line),
      ['[worker(worker-1)] INFO: Worker connected', '[core] INFO: starting'],
    )
  })

  it('leaves the job row out of graphile-worker’s own completed and failed lines', () => {
    const { lines, logger } = capture()
    const job = {
      id: '7',
      task_identifier: 'graph_step',
      attempts: 1,
      max_attempts: 3,
      payload: { runId: 'run-1', upgradeDiff: 'x'.repeat(5_000) },
    }
    const worker = logger.scope({ label: 'worker', workerId: 'worker-1' })
    worker.info('Completed task 7 (graph_step, 10.00ms) with success', {
      job,
      duration: 10,
      success: true,
    })
    worker.error("Failed task 7 (graph_step, 10.00ms, attempt 1 of 3) with error 'boom'", {
      failure: true,
      job,
      error: new Error('boom'),
      duration: 10,
    })
    assert.deepEqual(
      lines.map((entry) => entry.line),
      [
        '[worker(worker-1)] INFO: Completed task 7 (graph_step, 10.00ms) with success',
        "[worker(worker-1)] ERROR: Failed task 7 (graph_step, 10.00ms, attempt 1 of 3) with error 'boom'",
      ],
    )
  })

  it('reduces any other job row to its id, task and attempts', () => {
    const meta = formatLogMeta({
      job: {
        id: '7',
        task_identifier: 'graph_step',
        attempts: 2,
        max_attempts: 3,
        payload: { upgradeDiff: 'secret-free but long' },
      },
    })
    assert.equal(meta, '{"job":{"id":"7","task":"graph_step","attempts":2,"maxAttempts":3}}')
  })

  it('masks credentials by value shape and by key name', () => {
    const meta = formatLogMeta({
      runId: 'run-1',
      leaseToken: '2f1c6a1e-3c2b-4f7a-9d55-1a2b3c4d5e6f',
      lease_token: '2f1c6a1e-3c2b-4f7a-9d55-1a2b3c4d5e6f',
      authorization: 'token abc',
      error: 'fetch https://x-access-token:ghs_abcdefghijklmnopqrstuvwxyz0123@github.com failed',
      database: 'postgres://sanjeevani:hunter2-secret@db.example.com/app',
      // Counters and keys that only look like credentials stay readable.
      inputTokens: 1200,
      idempotencyKey: 'security:finding-1:abc',
    })
    assert.ok(!meta.includes('2f1c6a1e'), meta)
    assert.ok(!meta.includes('ghs_abcdefghijklmnopqrstuvwxyz0123'), meta)
    assert.ok(!meta.includes('hunter2-secret'), meta)
    assert.ok(!meta.includes('token abc'), meta)
    const parsed = JSON.parse(meta) as Record<string, unknown>
    assert.equal(parsed.leaseToken, '[redacted]')
    assert.equal(parsed.lease_token, '[redacted]')
    assert.equal(parsed.authorization, '[redacted]')
    assert.equal(parsed.runId, 'run-1')
    assert.equal(parsed.inputTokens, 1200)
    assert.equal(parsed.idempotencyKey, 'security:finding-1:abc')
  })

  it('masks a credential inside the message itself', () => {
    const { lines, logger } = capture()
    logger.info(
      'GitHub sync: clone of https://x-access-token:ghs_abcdefghijklmnopqrstuvwxyz0123@github.com failed',
    )
    assert.equal(lines.length, 1)
    assert.doesNotMatch(lines[0]?.line ?? '', /ghs_abcdefghijklmnopqrstuvwxyz0123/)
    assert.match(lines[0]?.line ?? '', /x-access-token:\[redacted\]@github\.com/)
  })

  it('writes an error’s name, message and code', () => {
    const error = Object.assign(new TypeError('socket hang up'), { code: 'ECONNRESET' })
    assert.equal(
      formatLogMeta({ error }),
      '{"error":{"name":"TypeError","message":"socket hang up","code":"ECONNRESET"}}',
    )
  })

  it('writes dates, big integers and nested objects as JSON can hold them', () => {
    const meta = formatLogMeta({
      resumeAt: new Date('2026-12-07T02:05:00.000Z'),
      size: 12n,
      result: { status: 'incomplete', counts: [1, 2] },
      skipped: undefined,
      callback: () => {},
    })
    assert.equal(
      meta,
      '{"resumeAt":"2026-12-07T02:05:00.000Z","size":"12","result":{"status":"incomplete","counts":[1,2]}}',
    )
  })

  it('survives a circular reference and keeps an object that appears twice', () => {
    const shared = { id: 'repo-1' }
    const loop: Record<string, unknown> = { name: 'loop' }
    loop.self = loop
    assert.equal(
      formatLogMeta({ a: shared, b: shared, loop }),
      '{"a":{"id":"repo-1"},"b":{"id":"repo-1"},"loop":{"name":"loop","self":"[circular]"}}',
    )
  })

  it('cuts metadata longer than the limit and says by how much', () => {
    const meta = formatLogMeta({ output: 'a'.repeat(MAX_LOG_META_CHARS * 2) })
    assert.ok(meta.startsWith('{"output":"aaa'), meta.slice(0, 20))
    assert.match(meta, /… \(\d+ more characters\)$/)
    assert.ok(meta.length < MAX_LOG_META_CHARS + 40)
  })

  it('caps long lists', () => {
    const meta = JSON.parse(formatLogMeta({ queued: Array.from({ length: 60 }, (_, i) => i) }))
    assert.equal(meta.queued.length, 51)
    assert.equal(meta.queued[50], '[10 more]')
  })

  it('prints nothing extra for empty metadata', () => {
    assert.equal(formatLogMeta({}), '')
    assert.equal(formatLogMeta(undefined), '')
    assert.equal(formatLogMeta({ skipped: undefined }), '')
  })

  it('uses the console method graphile-worker uses for each level', () => {
    const { lines, logger } = capture(true)
    logger.error('e')
    logger.warn('w')
    logger.info('i')
    logger.debug('d')
    assert.deepEqual(
      lines.map(({ level, line }) => `${level} ${line}`),
      [
        'error [core] ERROR: e',
        'warning [core] WARNING: w',
        'info [core] INFO: i',
        'debug [core] DEBUG: d',
      ],
    )
  })

  it('skips debug lines unless debug logging is on', () => {
    const { lines, logger } = capture(false)
    logger.debug('medium-confidence finding', { file: 'src/a.ts' })
    assert.deepEqual(lines, [])
  })
})

describe('worker logger: only graphile-worker’s own job lines are shortened', () => {
  it('keeps a task’s own success or failure metadata', () => {
    assert.equal(
      formatLogMeta({ success: true, runId: 'run-1' }),
      '{"success":true,"runId":"run-1"}',
    )
    assert.equal(
      formatLogMeta({ failure: true, reason: 'boom' }),
      '{"failure":true,"reason":"boom"}',
    )
  })
})
