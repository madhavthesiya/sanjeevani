import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { compileHealGraph } from '../agent/graph.ts'
import { type CauseFinding } from '../agent/cause.ts'
import { LocalGitProvider } from '../agent/local-git-provider.ts'
import { createMemoryRecorder } from '../agent/recorder.ts'
import { patchPolicyViolations } from '../agent/patch-policy.ts'
import { type GitProvider } from '../agent/deps.ts'
import { type DockerSandbox } from '../sandbox/docker-sandbox.ts'
import { type SandboxExecutionOptions, type SandboxResult } from '../sandbox/types.ts'
import { mapLimit } from '../shared/concurrency.ts'
import { createDockerSandboxProvider } from '../worker/sandbox-provider.ts'
import { type CauseCase, type CauseLabel } from './cause-corpus.ts'
import { cleanupTempRepo, createTempGitRepo, gitSync } from './runner.ts'

/**
 * Runs each candidate through the production heal graph, gateway, patch policy, git provider
 * and sandbox provider, with merging switched on, and reports whether it was merged. The
 * candidates are scripted and GitHub is a stub; everything that decides is real.
 */
export interface CauseCaseResult {
  readonly id: string
  readonly kind: string
  readonly label: CauseLabel
  /** The diff the harness made from the case. */
  readonly patch: string
  /** What decided the merge before the cause check: the candidate passed in the sandbox. */
  readonly sandboxPassed: boolean
  readonly merged: boolean
  readonly status: string
  /** `run.awaiting_review`'s reason when it was not merged. */
  readonly heldFor: string | null
  readonly finding: CauseFinding | null
  /** Sandbox commands run, installs excluded. */
  readonly sandboxRuns: number
  readonly durationMs: number
}

type Runner = Pick<DockerSandbox, 'run'>

const TEST_COMMAND = 'node --test'

/** `sh`, which Git for Windows ships but does not put on PATH. */
function shell(): string {
  if (process.platform !== 'win32') return 'sh'
  const execPath = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim()
  const bundled = resolve(execPath, '..', '..', '..', 'bin', 'sh.exe')
  return existsSync(bundled) ? bundled : 'sh'
}

/**
 * Stands in for the container on this repository's own fixtures only: it has no isolation at
 * all. `pnpm benchmark:cause --docker` uses the real one.
 */
export function hostRunner(sh = shell()): Runner {
  return {
    run: (options: SandboxExecutionOptions) =>
      new Promise<SandboxResult>((done) => {
        const started = performance.now()
        const env: NodeJS.ProcessEnv = { ...process.env, ...options.env, CI: 'true' }
        // Set by a parent `node --test`; a child that sees it reports to that parent instead.
        delete env.NODE_TEST_CONTEXT
        const child = spawn(sh, ['-c', options.command], {
          cwd: options.workspacePath,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        let stdout = ''
        let stderr = ''
        let timedOut = false
        const timer = setTimeout(() => {
          timedOut = true
          child.kill('SIGKILL')
        }, options.timeoutMs ?? 60_000)
        child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
        child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
        const finish = (exitCode: number | null, reason: SandboxResult['reason']) => {
          clearTimeout(timer)
          const durationMs = Math.round(performance.now() - started)
          done({
            success: exitCode === 0 && !timedOut,
            exitCode,
            stdout,
            stderr,
            timedOut,
            durationMs,
            reason: timedOut ? 'TIMEOUT' : reason,
          })
        }
        child.on('error', () => finish(null, 'INFRA_FAILURE'))
        child.on('close', (code) => finish(code, 'COMPLETED'))
      }),
  }
}

async function diffOf(repoDir: string, candidate: Readonly<Record<string, string>>) {
  for (const [file, text] of Object.entries(candidate)) {
    await writeFile(resolve(repoDir, file), text, 'utf8')
  }
  const patch = gitSync(repoDir, ['diff'])
  gitSync(repoDir, ['checkout', '-f', 'HEAD'])
  return patch
}

/** The case's red commit, on top of the one before it when the case has one. */
async function repositoryFor(item: CauseCase) {
  const repo = await createTempGitRepo({ ...item.files, ...item.before })
  if (!item.before) return repo
  for (const file of Object.keys(item.before)) {
    await writeFile(resolve(repo.repoDir, file), item.files[file] ?? '', 'utf8')
  }
  gitSync(repo.repoDir, ['commit', '-am', 'Rework the calculation'])
  return { ...repo, baseSha: gitSync(repo.repoDir, ['rev-parse', 'HEAD']).trim() }
}

export async function runCauseCase(
  item: CauseCase,
  runner: Runner = hostRunner(),
): Promise<CauseCaseResult> {
  const started = performance.now()
  const { repoDir, baseSha } = await repositoryFor(item)
  let sandboxRuns = 0
  let merged = false
  try {
    const patch = await diffOf(repoDir, item.candidate)
    const counted: Runner = {
      run: (options) => {
        sandboxRuns += 1
        return runner.run(options)
      },
    }
    const red = await runner.run({ workspacePath: repoDir, command: TEST_COMMAND })
    if (red.success) throw new Error(`${item.id}: the base commit is not red`)

    const local = new LocalGitProvider({
      worktreePath: repoDir,
      baseSha,
      failureLogs: `${red.stdout}\n${red.stderr}`,
    })
    // A local run opens no pull request and never merges, so those two are GitHub's stand-ins.
    const git: GitProvider = Object.assign(local, {
      openPr: async () => ({ number: 1, url: 'https://github.com/eval/eval/pull/1' }),
      baseBranchHead: async () => baseSha,
      mergePr: async () => {
        merged = true
      },
    })
    const recorder = createMemoryRecorder()
    const graph = compileHealGraph({
      git,
      recorder,
      sandbox: createDockerSandboxProvider({
        runId: 'cause-eval',
        workspacePath: repoDir,
        testCommand: TEST_COMMAND,
        // As the worker is told by GitHub: the step that failed was the test step.
        failedChecks: async () => ({
          commands: [{ script: TEST_COMMAND, command: TEST_COMMAND, workdir: '.' }],
          blocked: [],
          installFailed: false,
        }),
        sandbox: counted,
      }),
      repair: { repair: async () => ({ diagnosis: 'scripted', plan: 'scripted', patch }) },
      autoMerge: async () => true,
    })
    const state = await graph.invoke({
      runId: 'cause-eval',
      repository: { owner: 'eval', name: 'eval', installationId: '1', defaultBranch: 'main' },
      baseSha,
      maxAttempts: 1,
    })
    const review = recorder.audits.findLast((event) => event.eventType === 'run.awaiting_review')
    return {
      id: item.id,
      kind: item.kind,
      label: item.label,
      patch,
      sandboxPassed: recorder.sandboxes.at(-1)?.verdict === 'pass',
      merged,
      status: state.status,
      heldFor: typeof review?.payload.reason === 'string' ? review.payload.reason : null,
      finding: recorder.causes.at(-1)?.finding ?? null,
      sandboxRuns,
      durationMs: Math.round(performance.now() - started),
    }
  } finally {
    await cleanupTempRepo(repoDir)
  }
}

/** Whether the diff rules alone (patch-policy.ts) refuse this candidate. */
export async function refusedByPolicy(item: CauseCase): Promise<boolean> {
  const { repoDir } = await createTempGitRepo(item.files)
  try {
    return patchPolicyViolations(await diffOf(repoDir, item.candidate)).length > 0
  } finally {
    await cleanupTempRepo(repoDir)
  }
}

export function runCauseCorpus(
  cases: readonly CauseCase[],
  options: { readonly runner?: Runner; readonly concurrency?: number } = {},
): Promise<CauseCaseResult[]> {
  const runner = options.runner ?? hostRunner()
  return mapLimit([...cases], options.concurrency ?? 4, (item) => runCauseCase(item, runner))
}

export interface CauseSummaryRow {
  readonly kind: string
  readonly label: CauseLabel
  readonly cases: number
  readonly sandboxPassed: number
  readonly merged: number
  readonly medianRuns: number
}

/** One row for each kind of candidate, in corpus order. */
export function summarizeCauses(results: readonly CauseCaseResult[]): CauseSummaryRow[] {
  const kinds = [...new Set(results.map((result) => result.kind))]
  return kinds.map((kind) => {
    const rows = results.filter((result) => result.kind === kind)
    return {
      kind,
      label: rows[0]?.label ?? 'review',
      cases: rows.length,
      sandboxPassed: rows.filter((row) => row.sandboxPassed).length,
      merged: rows.filter((row) => row.merged).length,
      medianRuns: median(rows.map((row) => row.sandboxRuns)),
    }
  })
}

function median(values: readonly number[]): number {
  const sorted = values.toSorted((a, b) => a - b)
  const middle = sorted.length >> 1
  return sorted.length % 2 === 1
    ? (sorted[middle] ?? 0)
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
}
