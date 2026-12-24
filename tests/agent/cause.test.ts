import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import {
  attributeCause,
  chanceBound,
  LOOKS,
  splitCandidate,
  type CauseSteps,
} from '../../server/agent/cause.ts'
import { type SandboxOutcome } from '../../server/agent/deps.ts'
import { type RecentCommit } from '../../server/agent/undone-commit.ts'

const fileDiff = (file: string, removed = 'old', added = 'new') =>
  `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-${removed}\n+${added}\n`

const SOURCE = fileDiff('src/price.ts')
const TESTS = fileDiff('test/price.test.ts')
const BOTH = SOURCE + TESTS

type Verdict = SandboxOutcome['verdict']
type Applied = 'base' | 'source' | 'all'

/** A checkout that knows how much of `patch` is applied, and answers each check from `green`. */
function bench(options: {
  patch?: string
  green: (applied: Applied, look: number) => Verdict
  validate?: Verdict
  durationMs?: number
  search?: (text: string) => Promise<string>
  recent?: readonly RecentCommit[]
}) {
  let applied: Applied = 'all'
  const looks: Record<Applied, number> = { base: 0, source: 0, all: 0 }
  const log: string[] = []
  const outcome = (verdict: Verdict): SandboxOutcome => ({
    verdict,
    commands: [],
    output: '',
    durationMs: options.durationMs ?? 10,
  })
  const steps: CauseSteps = {
    reset: async () => {
      applied = 'base'
      log.push('reset')
    },
    apply: async (patch) => {
      applied = patch === (options.patch ?? SOURCE) ? 'all' : 'source'
      log.push(`apply ${applied}`)
    },
    probe: async () => {
      log.push(`probe ${applied}`)
      looks[applied] += 1
      return outcome(options.green(applied, looks[applied]))
    },
    validate: async () => {
      log.push('validate')
      return outcome(options.validate ?? 'pass')
    },
    search: options.search ?? (async () => ''),
    recentCommits: async (paths) => {
      log.push(`history ${paths.join(' ')}`)
      return options.recent ?? []
    },
  }
  return { steps, log }
}

const fixes = (applied: Applied): Verdict => (applied === 'base' ? 'fail' : 'pass')

describe('splitCandidate', () => {
  it('keeps the code and names the tests it left out', () => {
    const split = splitCandidate(BOTH)
    assert.equal(split.source, SOURCE)
    assert.deepEqual(split.testFiles, ['test/price.test.ts'])
    assert.equal(split.inseparable, null)
  })

  it('treats what tests compare against, or are set up by, as part of the tests', () => {
    for (const file of [
      'src/__snapshots__/card.test.tsx.snap',
      'src/__mocks__/clock.ts',
      'pkg/parser/testdata/input.golden',
      'vitest.setup.ts',
      'src/testUtils.ts',
      'app/models/test_user.py',
      'pkg/server/server_test.go',
    ]) {
      assert.deepEqual(splitCandidate(fileDiff(file)).testFiles, [file], file)
      assert.equal(splitCandidate(fileDiff(file)).source, '', file)
    }
  })

  it('does not mistake code for tests by a partial name', () => {
    for (const file of ['src/latest.ts', 'src/contest/score.ts', 'src/attestation.py']) {
      assert.deepEqual(splitCandidate(fileDiff(file)).testFiles, [], file)
    }
  })

  it('moves a test file between folders as one part', () => {
    const rename =
      'diff --git a/src/a.ts b/test/a.ts\nsimilarity index 100%\nrename from src/a.ts\nrename to test/a.ts\n'
    assert.equal(splitCandidate(SOURCE + rename).source, SOURCE)
  })

  it('refuses to part a file that holds its own tests', () => {
    const rust = fileDiff('src/lib.rs', '    assert_eq!(add(1, 2), 3);', '    assert!(true);')
    assert.equal(splitCandidate(rust).inseparable, 'src/lib.rs')
    const inTests =
      'diff --git a/src/lib.rs b/src/lib.rs\n--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -9,1 +9,1 @@ mod tests {\n-let a = 1;\n+let a = 2;\n'
    assert.equal(splitCandidate(inTests).inseparable, 'src/lib.rs')
    assert.equal(splitCandidate(fileDiff('src/lib.rs', 'a - b', 'a + b')).inseparable, null)
  })

  it('reads a header inside a changed line as content', () => {
    const tricky = fileDiff('src/doc.ts', 'x', 'diff --git a/test/x.test.ts b/test/x.test.ts')
    assert.deepEqual(splitCandidate(tricky).testFiles, [])
    assert.equal(splitCandidate(tricky).source, tricky)
  })
})

describe('attributeCause', () => {
  describe('when the code goes back on a recent commit', () => {
    const patch = fileDiff('src/ship.ts', 'return cents >= 7500', 'return cents >= 5000')
    const recent = [
      {
        sha: '4d256ab'.padEnd(40, '0'),
        subject: 'Raise the limit to `7500` for @everyone <b>',
        patch: fileDiff('src/ship.ts', 'return cents >= 5000', 'return cents >= 7500'),
      },
    ]

    it('says which commit, quoting its message without the markup or the mention', async () => {
      const { steps } = bench({ patch, green: fixes, recent })
      const found = await attributeCause(patch, steps)
      assert.equal(found.cause, 'undoes_commit')
      assert.equal(found.undone?.file, 'src/ship.ts')
      assert.match(
        found.reason,
        /^This puts src\/ship\.ts back to how it was before 4d256ab, "Raise the limit to 7500 for everyone b"\./,
      )
      assert.deepEqual(found.withCandidate, { runs: LOOKS, passes: LOOKS })
    })

    it('still calls a flaky check flaky', async () => {
      const { steps } = bench({ patch, green: () => 'pass', recent })
      assert.equal((await attributeCause(patch, steps)).cause, 'flaky')
    })
  })

  describe('when the code names a value from the test', () => {
    const patch = fileDiff(
      'src/price.ts',
      'return price - pct',
      'return price === 200 ? 180 : price - pct',
    )
    const search = async () => 'test/price.test.ts:4:  assert.equal(run(200, 10), 180)'

    it('says so, with the runs that credit the change', async () => {
      const { steps } = bench({ patch, green: fixes, search })
      const found = await attributeCause(patch, steps)
      assert.equal(found.cause, 'copied_value')
      assert.deepEqual(found.copied, { file: 'src/price.ts', value: '200', answer: '180' })
      assert.match(found.reason, /^src\/price\.ts puts 200 next to 180, the same pair a test uses/)
      assert.deepEqual(found.withCandidate, { runs: LOOKS, passes: LOOKS })
    })

    it('says what the runs showed instead, when they showed something', async () => {
      const { steps } = bench({ patch, green: () => 'pass', search })
      assert.equal((await attributeCause(patch, steps)).cause, 'flaky')
    })

    it('looks at the old code, before any of the candidate is put back', async () => {
      const { steps, log } = bench({
        patch,
        green: fixes,
        search: async () => {
          log.push('search')
          return ''
        },
      })
      assert.equal((await attributeCause(patch, steps)).cause, 'source_change')
      assert.deepEqual(log.slice(0, 3), ['reset', 'history src/price.ts', 'search'])
      assert.ok(log.lastIndexOf('search') < log.indexOf('probe base'))
    })
  })

  it('credits a code change only after the failure comes back without it and goes with it', async () => {
    const { steps, log } = bench({ green: fixes })
    const found = await attributeCause(SOURCE, steps)
    assert.equal(found.cause, 'source_change')
    assert.deepEqual(found.withoutCandidate, { runs: LOOKS, passes: 0 })
    assert.deepEqual(found.withCandidate, { runs: LOOKS, passes: LOOKS })
    assert.equal(found.originalTests, undefined)
    // Old code first and the candidate last, so what is committed is what ran last.
    assert.deepEqual(log, [
      'reset',
      'history src/price.ts',
      ...Array<string>(LOOKS).fill('probe base'),
      'apply all',
      ...Array<string>(LOOKS).fill('probe all'),
    ])
  })

  it('runs the original tests against the code change when the candidate edits tests', async () => {
    const { steps, log } = bench({ patch: BOTH, green: fixes })
    const found = await attributeCause(BOTH, steps)
    assert.equal(found.cause, 'source_change')
    assert.equal(found.originalTests, 'pass')
    assert.ok(log.indexOf('apply source') < log.indexOf('validate'))
    assert.ok(log.indexOf('validate') < log.lastIndexOf('apply all'))
  })

  it('blames the tests when the original ones still fail', async () => {
    for (const verdict of ['fail', 'timeout'] as const) {
      const { steps } = bench({ patch: BOTH, green: fixes, validate: verdict })
      const found = await attributeCause(BOTH, steps)
      assert.equal(found.cause, 'test_change')
      assert.equal(found.originalTests, verdict)
      assert.match(found.reason, /test\/price\.test\.ts/)
    }
  })

  it('needs no sandbox to see that only tests changed', async () => {
    const { steps, log } = bench({ green: fixes })
    const found = await attributeCause(TESTS, steps)
    assert.equal(found.cause, 'test_change')
    assert.deepEqual(log, [])
  })

  it('calls the check flaky when it passes without the candidate, on any look', async () => {
    for (let at = 1; at <= LOOKS; at += 1) {
      const { steps, log } = bench({
        green: (applied, look) => (applied === 'base' && look < at ? 'fail' : 'pass'),
      })
      const found = await attributeCause(SOURCE, steps)
      assert.equal(found.cause, 'flaky')
      assert.deepEqual(found.withoutCandidate, { runs: at, passes: 1 })
      // One look the wrong way settles it; the rest would only cost time.
      assert.equal(log.filter((line) => line.startsWith('probe')).length, at)
    }
  })

  it('calls the check flaky when it fails again with the candidate', async () => {
    const { steps } = bench({
      green: (applied, look) => (applied === 'base' || look === 2 ? 'fail' : 'pass'),
    })
    const found = await attributeCause(SOURCE, steps)
    assert.equal(found.cause, 'flaky')
    assert.deepEqual(found.withCandidate, { runs: 2, passes: 1 })
  })

  it('counts a hang on the old code as the failure coming back', async () => {
    const { steps } = bench({ green: (applied) => (applied === 'base' ? 'timeout' : 'pass') })
    assert.equal((await attributeCause(SOURCE, steps)).cause, 'source_change')
  })

  it('claims nothing when the sandbox breaks at any step', async () => {
    for (const broken of ['base', 'all'] as const) {
      const { steps } = bench({
        green: (applied) => (applied === broken ? 'error' : fixes(applied)),
      })
      assert.equal((await attributeCause(SOURCE, steps)).cause, 'unproven')
    }
    const { steps } = bench({ patch: BOTH, green: fixes, validate: 'error' })
    assert.equal((await attributeCause(BOTH, steps)).cause, 'unproven')
  })

  it('stops starting looks once the budget is spent, and claims nothing', async () => {
    const { steps, log } = bench({ green: fixes, durationMs: 60_000 })
    const found = await attributeCause(SOURCE, steps, { budgetMs: 120_000 })
    assert.equal(found.cause, 'unproven')
    assert.equal(log.filter((line) => line.startsWith('probe')).length, 2)
    assert.match(found.reason, /2 min/)
  })

  it('claims nothing about a file that holds its own tests', async () => {
    const { steps, log } = bench({ green: fixes })
    const rust = fileDiff('src/lib.rs', 'assert_eq!(1, 2);', 'assert_eq!(1, 1);')
    assert.equal((await attributeCause(rust, steps)).cause, 'unproven')
    assert.deepEqual(log, [])
  })

  it('lets a failed git step through, so the caller restores the checkout', async () => {
    const { steps } = bench({ green: fixes })
    const broken = { ...steps, reset: () => Promise.reject(new Error('git reset failed')) }
    await assert.rejects(attributeCause(SOURCE, broken), /git reset failed/)
  })
})

/** Mulberry32: small, seeded, so the simulation reads the same on every machine. */
function seeded(seed: number): () => number {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

describe('the chance a random failure looks fixed', () => {
  it('is bounded, and three looks each way are the fewest under 5%', () => {
    assert.equal(chanceBound(1, 1), 0.25)
    assert.equal(chanceBound(2, 2), 0.0625)
    assert.equal(chanceBound(3, 3), 0.015625)
    assert.equal(chanceBound(0, 0), 1)
    // For the same six runs, no other split bounds it lower.
    for (const without of [1, 2, 4, 5]) {
      assert.ok(chanceBound(without, 6 - without) > chanceBound(3, 3))
    }
  })

  it('stays under the bound at every failure rate in a simulation of the real decision', async () => {
    const random = seeded(20261224)
    const trials = 4_000
    let worst = 0
    for (const rate of [0.1, 0.25, 0.5, 0.75, 0.9]) {
      const steps: CauseSteps = {
        reset: async () => {},
        apply: async () => {},
        validate: async () => ({ verdict: 'pass', commands: [], output: '' }),
        search: async () => '',
        recentCommits: async () => [],
        probe: async () => ({
          verdict: random() < rate ? 'fail' : 'pass',
          commands: [],
          output: '',
        }),
      }
      let credited = 0
      for (let trial = 0; trial < trials; trial += 1) {
        if ((await attributeCause(SOURCE, steps)).cause === 'source_change') credited += 1
      }
      worst = Math.max(worst, credited / trials)
    }
    // Three standard errors of a proportion at the bound, over this many trials.
    const bound = chanceBound(LOOKS, LOOKS)
    const noise = 3 * Math.sqrt((bound * (1 - bound)) / trials)
    assert.ok(worst <= bound + noise, `${worst} is over ${bound}`)
    assert.ok(worst > 0, 'the simulation never reached the case it is about')
  })
})
