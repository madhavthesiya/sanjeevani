import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

const script = path.resolve(import.meta.dirname, '../../deploy/deploy.sh')

interface Containers {
  /** What the new API's health check says. */
  readonly apiHealth?: 'healthy' | 'unhealthy'
  /** The worker's `Running Restarting RestartCount`, as docker inspect prints them. */
  readonly worker?: string
}

/**
 * Runs `call` with deploy.sh's functions loaded, `docker` replaced by a recorder that answers for
 * the containers, and `sleep` replaced by a clock that only moves bash's SECONDS. Returns every
 * line the recorder and `call` wrote.
 */
function run(call: string, containers: Containers = {}): string[] {
  const source = readFileSync(script, 'utf8')
  // The script ends by running main; the functions are wanted, not a deploy.
  const functions = source.replace(/\nmain "\$@"\nexit\s*$/, '\n')
  assert.notEqual(functions, source, 'deploy.sh still ends with main "$@"; exit')
  const dir = mkdtempSync(path.join(tmpdir(), 'sanjeevani-deploy-test-'))
  const calls = path.join(dir, 'calls')
  try {
    // As a file: a script this long and this quoted does not survive Windows as a `-c` argument.
    const harness = path.join(dir, 'harness.sh')
    writeFileSync(
      harness,
      `${functions}
sleep() { SECONDS=$((SECONDS + \${1%.*})); }
docker() {
  printf '%s|%s\\n' "\${SANJEEVANI_IMAGE:-}" "docker $*" >> "$CALLS"
  case "$*" in
    "compose ps -q api") echo api-container ;;
    "compose ps -q worker") echo worker-container ;;
    "inspect -f {{.State.Health.Status}} api-container") echo "$API_HEALTH" ;;
    "inspect -f {{.RestartCount}} worker-container") echo 0 ;;
    "inspect -f {{.State.Running}} {{.State.Restarting}} {{.RestartCount}} worker-container") echo "$WORKER" ;;
  esac
}
${call}
`,
    )
    execFileSync('bash', [harness], {
      env: {
        PATH: process.env.PATH ?? '',
        CALLS: calls,
        API_HEALTH: containers.apiHealth ?? 'healthy',
        WORKER: containers.worker ?? 'true false 0',
        SANJEEVANI_DEPLOY_WORKER_SETTLE: '30',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    return readFileSync(calls, 'utf8').trim().split('\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Only the compose commands that change containers. */
function composeCalls(call: string, containers?: Containers): string[] {
  return run(call, containers).filter((line) => /\|docker compose (run|stop|up|exec) /.test(line))
}

const outcome = (call: string) => `if ${call}; then echo ok; else echo failed; fi >> "$CALLS"`

const reload = (image: string) =>
  `${image}|docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile`

describe('deploy/deploy.sh', () => {
  it('stops the old worker while the old API serves, then the API, then the new worker', () => {
    // One `up` of api and worker kept the new API from starting until the old worker had
    // finished its running jobs (up to 15 min): the API was down for that whole time.
    assert.deepEqual(composeCalls('start sanjeevani-server:new'), [
      'sanjeevani-server:new|docker compose run --rm --no-deps migrate',
      'sanjeevani-server:new|docker compose stop worker',
      'sanjeevani-server:new|docker compose up -d --no-build --no-deps --remove-orphans api caddy',
      reload('sanjeevani-server:new'),
      'sanjeevani-server:new|docker compose up -d --no-build --no-deps worker',
    ])
  })

  it('starts no new worker when the new API is not healthy', () => {
    assert.deepEqual(
      composeCalls('start sanjeevani-server:new || true', { apiHealth: 'unhealthy' }),
      [
        'sanjeevani-server:new|docker compose run --rm --no-deps migrate',
        'sanjeevani-server:new|docker compose stop worker',
        'sanjeevani-server:new|docker compose up -d --no-build --no-deps --remove-orphans api caddy',
        reload('sanjeevani-server:new'),
      ],
    )
  })

  it('leaves the API alone when the worker cannot be stopped', () => {
    const calls = composeCalls(`
docker() {
  printf '%s|%s\\n' "\${SANJEEVANI_IMAGE:-}" "docker $*" >> "$CALLS"
  [[ "$*" != "compose stop worker" ]]
}
start sanjeevani-server:new || true`)
    assert.deepEqual(calls, [
      'sanjeevani-server:new|docker compose run --rm --no-deps migrate',
      'sanjeevani-server:new|docker compose stop worker',
    ])
  })

  it('rolls back the API first, without waiting for a worker to drain', () => {
    assert.deepEqual(composeCalls('restore_services sanjeevani-server:old'), [
      'sanjeevani-server:old|docker compose up -d --no-build --no-deps --remove-orphans api caddy',
      reload('sanjeevani-server:old'),
      'sanjeevani-server:old|docker compose up -d --no-build --no-deps worker',
    ])
  })

  it('still starts the worker when a rollback’s API is not healthy, and says it failed', () => {
    const lines = run(outcome('restore_services sanjeevani-server:old'), { apiHealth: 'unhealthy' })
    assert.ok(
      lines.includes('sanjeevani-server:old|docker compose up -d --no-build --no-deps worker'),
    )
    assert.equal(lines.at(-1), 'failed')
  })

  it('passes a worker that stays up through the settling time', () => {
    const lines = run(outcome('wait_healthy sanjeevani-server:new'))
    assert.equal(lines.at(-1), 'ok')
    // Looked at more than once: a single look a moment after `up` let a crash-looping worker pass.
    const looks = lines.filter((line) => line.includes('{{.State.Running}}'))
    assert.ok(looks.length >= 5, `looked at the worker ${looks.length} times`)
  })

  it('fails a worker that restarts, or stops, while it settles', () => {
    for (const worker of ['true true 1', 'true false 1', 'false false 0']) {
      assert.equal(
        run(outcome('wait_healthy sanjeevani-server:new'), { worker }).at(-1),
        'failed',
        worker,
      )
    }
  })
})
