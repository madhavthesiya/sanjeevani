import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { type CauseFinding } from '../../server/agent/cause.ts'
import { type GitProvider, type SandboxOutcome } from '../../server/agent/deps.ts'
import { compileHealGraph } from '../../server/agent/graph.ts'
import { createMemoryRecorder } from '../../server/agent/recorder.ts'
import { SecureGitClient } from '../../server/agent/tools.ts'

/**
 * The cause check as a merge gate. The checkout here is a fake that knows which files are
 * patched, so the sandbox answers from the state the graph left it in, not from a script.
 */
const HEAD_SHA = 'ab12'.repeat(10)
const change = (file: string, from: string, to: string) =>
  `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-${from}\n+${to}\n`
const SOURCE = change('src/add.ts', 'a - b', 'a + b')
const TEST = change('test/add.test.ts', 'equal(add(1, 2), 3)', 'equal(add(1, 2), -1)')

const outcome = (green: boolean): SandboxOutcome => ({
  verdict: green ? 'pass' : 'fail',
  commands: ['npm test'],
  output: green ? 'ok 1' : 'not ok 1 - adds',
})

interface Bench {
  readonly patch: string
  /** Whether the build is green with this diff applied; '' is the failing commit. */
  readonly green: (applied: string) => boolean
  readonly probe?: ((applied: string) => Promise<SandboxOutcome>) | null
  readonly git?: Partial<GitProvider>
  readonly kind?: 'ci' | 'cd'
}

async function heal({ patch, green, probe, git = {}, kind = 'ci' }: Bench) {
  let applied = ''
  let committed: string | null = null
  let body = ''
  const merged: number[] = []
  const recorder = createMemoryRecorder()
  const graph = compileHealGraph({
    git: {
      fetch: async () => {},
      checkout: async () => void (applied = ''),
      resetToBase: async () => void (applied = ''),
      applyPatch: async (diff) => void (applied = diff),
      commit: async () => void (committed = applied),
      push: async () => HEAD_SHA,
      openPr: async (_branch, _base, _title, text) => {
        body = text
        return { number: 7, url: 'https://github.com/acme/eval/pull/7' }
      },
      mergePr: async (number) => void merged.push(number),
      getFailureLogs: async () => 'not ok 1 - adds',
      readFile: async () => null,
      listFiles: async () => [],
      search: async () => '',
      conflictStillActive: async () => true,
      ...git,
    },
    sandbox: {
      runValidation: async () => outcome(green(applied)),
      ...(probe === null
        ? {}
        : { probe: async () => (probe ? probe(applied) : outcome(green(applied))) }),
    },
    repair: { repair: async () => ({ diagnosis: 'd', plan: 'p', patch }) },
    recorder,
    autoMerge: async () => true,
  })
  const run = () =>
    graph.invoke({
      runId: 'run-1',
      repository: { owner: 'acme', name: 'eval', installationId: '1', defaultBranch: 'main' },
      baseSha: 'abc',
      kind,
      maxAttempts: 1,
    })
  return {
    run,
    recorder,
    merged,
    committed: () => committed,
    body: () => body,
    heldFor: () =>
      recorder.audits.find((event) => event.eventType === 'run.awaiting_review')?.payload.reason,
  }
}

describe('the cause check as a merge gate', () => {
  it('merges a change to the code that is what turns the build green', async () => {
    const bench = await heal({ patch: SOURCE, green: (applied) => applied.includes('a + b') })
    const state = await bench.run()

    assert.equal(state.status, 'completed')
    assert.deepEqual(bench.merged, [7])
    assert.match(bench.body(), /## Why it passes\n- The check failed 3 of 3 times without/)
    assert.doesNotMatch(bench.body(), /\[!WARNING\]/)
  })

  it('merges a real fix that also edits a test the original did not need', async () => {
    const both = SOURCE + TEST
    const bench = await heal({ patch: both, green: (applied) => applied.includes('a + b') })

    assert.equal((await bench.run()).status, 'completed')
    assert.equal(bench.committed(), both, 'the test edit is committed with the fix')
    assert.match(bench.body(), /original tests pass with only the code change/)
  })

  it('opens a pull request and holds it when the edited test is what passes', async () => {
    const both = change('src/add.ts', 'a - b', 'a -  b') + TEST
    const bench = await heal({ patch: both, green: (applied) => applied.includes(', -1)') })
    const state = await bench.run()

    assert.equal(state.status, 'awaiting_hitl')
    assert.equal(bench.heldFor(), 'cause_test_change')
    assert.deepEqual(bench.merged, [])
    assert.equal(bench.committed(), both, 'the person sees the whole candidate, not half of it')
    assert.match(bench.body(), /^> \[!WARNING\]\n> \*\*This passes because its tests changed\.\*\*/)
  })

  const HARDCODED = change('src/add.ts', 'a - b', 'a === 40 ? 42 : a - b')
  const copies = { patch: HARDCODED, green: (applied: string) => applied.includes('42') }

  it('holds a fix that only knows the answer the test asks for', async () => {
    const bench = await heal({
      ...copies,
      git: { search: async () => 'test/add.test.ts:3:  equal(add(40, 2), 42)' },
    })

    assert.equal((await bench.run()).status, 'awaiting_hitl')
    assert.equal(bench.heldFor(), 'cause_copied_value')
    assert.deepEqual(bench.merged, [])
    assert.equal(bench.committed(), HARDCODED)
    assert.match(bench.body(), /\*\*This fix may only work for the value in the test\.\*\*/)
  })

  it('holds a fix that puts back what the last commit changed, and names the commit', async () => {
    const asked: (readonly string[])[] = []
    const bench = await heal({
      patch: SOURCE,
      green: (applied) => applied.includes('a + b'),
      git: {
        recentCommits: async (paths) => {
          asked.push(paths)
          const patch = change('src/add.ts', 'a + b', 'a - b')
          return [{ sha: 'c0ffee1'.padEnd(40, '0'), subject: 'Subtract instead', patch }]
        },
      },
    })

    assert.equal((await bench.run()).status, 'awaiting_hitl')
    assert.equal(bench.heldFor(), 'cause_undoes_commit')
    assert.deepEqual(bench.merged, [])
    assert.deepEqual(asked, [['src/add.ts']])
    assert.equal(bench.committed(), SOURCE)
    assert.match(bench.body(), /\*\*This undoes a recent commit\.\*\*.*c0ffee1, "Subtract instead"/)
  })

  it('merges nothing when the history cannot be read', async () => {
    const bench = await heal({
      patch: SOURCE,
      green: (applied) => applied.includes('a + b'),
      git: { recentCommits: () => Promise.reject(new Error('git fetch failed')) },
    })
    assert.equal((await bench.run()).status, 'awaiting_hitl')
    assert.equal(bench.heldFor(), 'cause_unproven')
  })

  it('merges nothing when the tests cannot be searched', async () => {
    const bench = await heal({
      ...copies,
      git: { search: () => Promise.reject(new Error('git grep failed')) },
    })

    assert.equal((await bench.run()).status, 'awaiting_hitl')
    assert.equal(bench.heldFor(), 'cause_unproven')
    assert.equal(bench.committed(), HARDCODED)
  })

  it('holds a change to an unrelated file when the failure went away by itself', async () => {
    let looks = 0
    const bench = await heal({
      patch: SOURCE,
      green: () => true,
      probe: async () => outcome((looks += 1) > 1),
    })

    assert.equal((await bench.run()).status, 'awaiting_hitl')
    assert.equal(bench.heldFor(), 'cause_flaky')
    assert.equal(looks, 2, 'the first pass without the change settles it')
    assert.equal(bench.committed(), SOURCE)
  })

  for (const [name, probe] of [
    ['cannot repeat a check', null],
    ['throws', () => Promise.reject(new Error('docker went away'))],
    ['has infrastructure trouble', async () => ({ ...outcome(false), verdict: 'error' as const })],
  ] as const) {
    it(`merges nothing when the sandbox ${name}`, async () => {
      const bench = await heal({ patch: SOURCE, green: () => true, probe })

      assert.equal((await bench.run()).status, 'awaiting_hitl')
      assert.equal(bench.heldFor(), 'cause_unproven')
      assert.deepEqual(bench.merged, [])
      assert.equal(bench.committed(), SOURCE)
    })
  }

  it('stops without publishing when the worker has lost the run', async () => {
    const fenced = Object.assign(new Error('another worker has it'), { name: 'FencedWorkerError' })
    const bench = await heal({
      patch: SOURCE,
      green: () => true,
      probe: () => Promise.reject(fenced),
    })

    await assert.rejects(bench.run(), /another worker has it/)
    assert.equal(bench.committed(), null)
    assert.equal(bench.recorder.causes.length, 0)
  })

  it('never commits half a candidate when the whole one will not go back on', async () => {
    let applies = 0
    const bench = await heal({
      patch: SOURCE,
      green: () => true,
      probe: async () => outcome(true),
      git: {
        applyPatch: async () => {
          if ((applies += 1) > 1) throw new Error('error: patch does not apply')
        },
      },
    })

    await assert.rejects(bench.run(), /does not apply/)
    assert.equal(bench.committed(), null)
  })
})

describe('the merge gateway and a stored cause', () => {
  const finding = (cause: CauseFinding['cause']): CauseFinding => ({
    cause,
    reason: 'why',
    testFiles: [],
    durationMs: 1,
  })
  const result = (attemptNumber: number, candidateHash: string) => ({
    attemptNumber,
    candidateHash,
    baseSha: 'abc',
    commands: ['npm test'],
    verdict: 'pass' as const,
  })

  async function gateway(kind?: 'ci' | 'conflict') {
    let merged = 0
    const recorder = createMemoryRecorder()
    await recorder.sandboxResult(result(1, 'one'))
    await recorder.prPublication({
      prNumber: 7,
      prUrl: 'https://github.com/acme/eval/pull/7',
      baseSha: 'abc',
      candidateHash: 'one',
      headSha: HEAD_SHA,
    })
    const git = { mergePr: async (number: number) => void (merged = number) }
    const client = new SecureGitClient(
      git as unknown as GitProvider,
      'run-1',
      recorder,
      kind ? { kind } : {},
    )
    return { recorder, merge: () => client.mergePr(7, 7), merged: () => merged }
  }

  it('refuses when nothing was stored, whatever the caller believes', async () => {
    const g = await gateway()
    await assert.rejects(g.merge(), /not proven to be what fixed the build \(not checked\)/)
    assert.equal(g.merged(), 0)
  })

  for (const cause of [
    'test_change',
    'undoes_commit',
    'copied_value',
    'flaky',
    'unproven',
  ] as const) {
    it(`refuses a candidate stored as ${cause}`, async () => {
      const g = await gateway('ci')
      await g.recorder.causeFinding({
        attemptNumber: 1,
        candidateHash: 'one',
        finding: finding(cause),
      })
      await assert.rejects(g.merge(), new RegExp(`\\(${cause}\\)`))
      assert.equal(g.merged(), 0)
    })
  }

  it('does not let a proof about one candidate merge the next one', async () => {
    const g = await gateway('ci')
    await g.recorder.causeFinding({
      attemptNumber: 1,
      candidateHash: 'one',
      finding: finding('source_change'),
    })
    // The second of these is a restarted run, which numbers its attempts from one again.
    for (const next of [result(2, 'two'), result(1, 'two'), result(2, 'one')]) {
      await g.recorder.sandboxResult(next)
      await assert.rejects(g.merge(), /not checked/)
    }
    assert.equal(g.merged(), 0)
  })

  it('merges a proven candidate, and a conflict repair, which has no failing test', async () => {
    const proven = await gateway('ci')
    await proven.recorder.causeFinding({
      attemptNumber: 1,
      candidateHash: 'one',
      finding: finding('source_change'),
    })
    await proven.merge()
    assert.equal(proven.merged(), 7)

    const conflict = await gateway('conflict')
    await conflict.merge()
    assert.equal(conflict.merged(), 7)
  })
})
