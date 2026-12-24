import { findCopiedValue, type CopiedValue, type SearchBase } from './copied-value.ts'
import { type SandboxOutcome } from './deps.ts'
import { filesOf, isTestFile, type FileChange } from './patch-policy.ts'
import {
  findUndoneCommit,
  pathsBefore,
  type RecentCommit,
  type UndoneCommit,
} from './undone-commit.ts'

/**
 * Whether the candidate's change to the code is what turned the build green.
 *
 * A passing sandbox says the build is green with the candidate applied. It does not say why: a
 * weakened assertion is green too, and so is a flaky test that happened to pass this time. This
 * takes parts of the candidate away and looks at what the tests do then:
 *
 *   1. without the candidate the failure has to come back, every time
 *   2. with only its non-test files, the original tests have to pass
 *   3. with the whole candidate the failure has to be gone, every time
 *
 * Those three read no test code, so they hold for any language whose tests live in their own
 * files. A change that passes them may still go back on a commit that was meant, which
 * undone-commit.ts looks for, or only recognise the test's input, which copied-value.ts looks
 * for. The rules in patch-policy.ts refuse the obvious cases before any of this runs.
 * See docs/cause-check.md for the design, the measurements, and what it cannot see.
 */
export type Cause =
  /** The change to the code fixes the original tests, repeatably. The only one that merges. */
  | 'source_change'
  /** Green depends on the candidate's edits to the tests. */
  | 'test_change'
  /** The code change does it, by putting back what a recent commit changed. */
  | 'undoes_commit'
  /** The code change does it, by naming a value that seems to come from the test. */
  | 'copied_value'
  /** The failure comes and goes on the same code. */
  | 'flaky'
  /** The check could not be finished, so nothing is claimed. */
  | 'unproven'

export interface CauseTally {
  readonly runs: number
  readonly passes: number
}

export interface CauseFinding {
  readonly cause: Cause
  /** One sentence for the person reviewing the pull request. */
  readonly reason: string
  /** The failing check with nothing applied. Absent when it was not needed. */
  readonly withoutCandidate?: CauseTally
  /** The failing check with the whole candidate applied. */
  readonly withCandidate?: CauseTally
  /** The full validation with the candidate's test edits left out. Absent when it made none. */
  readonly originalTests?: SandboxOutcome['verdict']
  /** The recent commit the code change goes back on. */
  readonly undone?: UndoneCommit
  /** What the code change seems to have taken from a test. */
  readonly copied?: CopiedValue
  /** The test files the candidate edits. */
  readonly testFiles: readonly string[]
  /** Time in the sandbox, installs included. */
  readonly durationMs: number
}

/**
 * Looks each way. A test that fails at random, with an edit that has nothing to do with it,
 * gets through both with probability p^m (1 - p)^n, which is largest at p = m / (m + n) and
 * smallest overall when the looks are split evenly. Two each way allows 6.3%, three 1.6%: the
 * fewest that stay under 5% whatever the test's own failure rate is.
 */
export const LOOKS = 3

/** The most often an unrelated edit to a randomly failing test can pass, at the worst p. */
export function chanceBound(without: number, withCandidate: number): number {
  const total = without + withCandidate
  if (total === 0) return 1
  return (without / total) ** without * (withCandidate / total) ** withCandidate
}

/** No new look starts past this. A slow suite is left for a person instead of holding a worker. */
export const CAUSE_BUDGET_MS = 10 * 60_000

/** What tests compare against or are set up by: an edit here can make them pass like one to a test. */
const TEST_SUPPORT = [
  /(^|\/)(__snapshots__|__fixtures__|__mocks__|fixtures?|testdata|test-data|golden|e2e|cypress)\//,
  /\.(snap|golden|approved\.\w+)$/,
  /(^|\/)(jest|vitest|tests?|mocha)[.-]?(setup|utils?|helpers?)\.[cm]?[jt]sx?$/i,
]

/** Tests written in the same file as the code they test, which a diff by file cannot part. */
const INLINE_TEST =
  /#\[(\w+::)?test\]|#\[cfg\(test\)\]|\bmod tests?\b|\b(debug_)?assert(_eq|_ne)?!|import\.meta\.vitest/

const holdsTests = (file: string) =>
  isTestFile(file) || TEST_SUPPORT.some((pattern) => pattern.test(file))

export interface SplitCandidate {
  /** The candidate without its test edits; empty when it changes nothing else. */
  readonly source: string
  readonly testFiles: readonly string[]
  /** A file whose code and tests cannot be told apart, when there is one. */
  readonly inseparable: string | null
}

const pathsOf = (file: FileChange) =>
  [file.from, file.to].filter((name): name is string => name !== null)

/** Parts a candidate by file. Each part of a git diff applies without the others. */
export function splitCandidate(patch: string): SplitCandidate {
  // Every line inside a hunk starts with a space, `+`, `-` or `\`, so this is always a header.
  const sections = patch.split(/^(?=diff --git )/m).filter((part) => part.trim() !== '')
  const source: string[] = []
  const testFiles: string[] = []
  let inseparable: string | null = null
  for (const section of sections) {
    const files = filesOf(section)
    const paths = files.flatMap(pathsOf)
    const tests = paths.filter(holdsTests)
    if (files.length > 1 && tests.length > 0) inseparable ??= tests[0] ?? null
    if (tests.length > 0) {
      testFiles.push(tests.at(-1) ?? '')
      continue
    }
    source.push(section)
    const inline = files.some((file) => [...file.added, ...file.removed].some(isInlineTest))
    if (inline || /^@@.*@@.*\bmod tests?\b/m.test(section)) inseparable ??= paths[0] ?? null
  }
  return { source: source.join(''), testFiles, inseparable }
}

const isInlineTest = (line: string) => INLINE_TEST.test(line)

export interface CauseSteps {
  /** Puts the checkout back to the failing commit. */
  readonly reset: () => Promise<void>
  /** Resets, then applies this diff. */
  readonly apply: (patch: string) => Promise<void>
  /** Runs the check that reproduced the failure, once, on the checkout as it is. */
  readonly probe: () => Promise<SandboxOutcome>
  /** Runs the whole validation on the checkout as it is. */
  readonly validate: () => Promise<SandboxOutcome>
  /** Finds text in the tracked files. Only called with nothing applied. */
  readonly search: SearchBase
  /** The newest commits that touched these files, newest first. */
  readonly recentCommits: (paths: readonly string[]) => Promise<readonly RecentCommit[]>
}

/** Stops the looks with a finding. Never leaves this file. */
class Settled extends Error {
  readonly finding: Omit<CauseFinding, 'testFiles' | 'durationMs'>
  constructor(finding: Omit<CauseFinding, 'testFiles' | 'durationMs'>) {
    super(finding.reason)
    this.finding = finding
  }
}

/**
 * Attributes a candidate the sandbox has just passed. It leaves the whole candidate applied
 * unless a step throws, and then the caller has to put it back.
 *
 * The order is deliberate. The old code comes first, so build output the candidate left behind
 * shows up as a failure that did not come back, and not as original tests that pass. The
 * candidate comes last, so the final thing to run is the checkout that will be committed.
 */
export async function attributeCause(
  patch: string,
  steps: CauseSteps,
  options: { readonly looks?: number; readonly budgetMs?: number } = {},
): Promise<CauseFinding> {
  const looks = options.looks ?? LOOKS
  const budgetMs = options.budgetMs ?? CAUSE_BUDGET_MS
  const split = splitCandidate(patch)
  let durationMs = 0

  const spend = async (step: () => Promise<SandboxOutcome>, known: Partial<CauseFinding>) => {
    if (durationMs >= budgetMs) {
      throw new Settled({
        ...known,
        cause: 'unproven',
        reason: `The checks take too long to repeat (${minutes(durationMs)} so far), so it is not known whether this change is what fixed them.`,
      })
    }
    const outcome = await step()
    durationMs += outcome.durationMs ?? 0
    if (outcome.verdict === 'error') {
      throw new Settled({
        ...known,
        cause: 'unproven',
        reason:
          'The sandbox stopped working while the fix was being checked against the old code, so it is not known whether this change is what fixed the build.',
      })
    }
    return outcome
  }

  /** Stops at the first look that goes the other way; one is enough to know. */
  const look = async (expected: 'pass' | 'fail', known: Partial<CauseFinding>) => {
    let runs = 0
    let passes = 0
    while (runs < looks) {
      const passed = (await spend(steps.probe, known)).verdict === 'pass'
      runs += 1
      if (passed) passes += 1
      if (passed !== (expected === 'pass')) break
    }
    return { runs, passes }
  }

  const attribute = async (): Promise<Omit<CauseFinding, 'testFiles' | 'durationMs'>> => {
    if (split.inseparable !== null) {
      return {
        cause: 'unproven',
        reason: `${split.inseparable} holds tests next to the code, so the fix could not be tried without its test edits.`,
      }
    }
    if (split.source === '') {
      return {
        cause: 'test_change',
        reason: `Only tests changed (${list(split.testFiles)}). That is right if they were out of date, and hides the failure if they were not.`,
      }
    }

    await steps.reset()
    const recent = await steps.recentCommits(pathsBefore(split.source))
    const undone = findUndoneCommit(split.source, recent)
    const copied = undone === null ? await findCopiedValue(split.source, steps.search) : null
    const withoutCandidate = await look('fail', {})
    if (withoutCandidate.passes > 0) {
      return {
        cause: 'flaky',
        reason: `The failing check also passed without this change (run ${withoutCandidate.runs} of ${looks}), so passing with it proves nothing.`,
        withoutCandidate,
      }
    }

    let originalTests: SandboxOutcome['verdict'] | undefined
    if (split.testFiles.length > 0) {
      await steps.apply(split.source)
      originalTests = (await spend(steps.validate, { withoutCandidate })).verdict
      if (originalTests !== 'pass') {
        return {
          cause: 'test_change',
          reason: `The original tests still fail with only the code change applied. The build passes because ${list(split.testFiles)} changed too.`,
          withoutCandidate,
          originalTests,
        }
      }
    }

    await steps.apply(patch)
    const known = { withoutCandidate, ...(originalTests ? { originalTests } : {}) }
    const withCandidate = await look('pass', known)
    if (withCandidate.passes < withCandidate.runs) {
      return {
        ...known,
        cause: 'flaky',
        reason: `The check passed at first and then failed with this change applied (run ${withCandidate.runs} of ${looks}).`,
        withCandidate,
      }
    }
    // These two come last, because they only read: anything the runs showed is said instead.
    if (undone !== null) {
      return {
        ...known,
        cause: 'undoes_commit',
        reason: undoneReason(undone),
        withCandidate,
        undone,
      }
    }
    if (copied !== null) {
      return {
        ...known,
        cause: 'copied_value',
        reason: copiedReason(copied),
        withCandidate,
        copied,
      }
    }
    return {
      ...known,
      cause: 'source_change',
      reason: `The check failed ${withoutCandidate.runs} of ${withoutCandidate.runs} times without this change and passed ${withCandidate.runs} of ${withCandidate.runs} times with it.`,
      withCandidate,
    }
  }

  let found: Omit<CauseFinding, 'testFiles' | 'durationMs'>
  try {
    found = await attribute()
  } catch (error) {
    if (!(error instanceof Settled)) throw error
    found = error.finding
  }
  return { ...found, testFiles: split.testFiles, durationMs }
}

function undoneReason({ sha, subject, file }: UndoneCommit): string {
  return `This puts ${file} back to how it was before ${sha.slice(0, 7)}, "${plain(subject)}". Merge it if that commit was a mistake. If it was meant, close this and update the test.`
}

/** Someone's commit message, made safe to quote in a pull request: no markup, no mentions. */
const plain = (text: string) => short(text.replace(/[`*_<>[\]|@#\\"]/g, '').trim())

function copiedReason({ file, value, answer }: CopiedValue): string {
  const what =
    answer === null
      ? `${file} checks for exactly ${short(value)}, which only the tests mention`
      : `${file} puts ${short(value)} next to ${short(answer)}, the same pair a test uses`
  return `${what}. Check that the fix works for other values too, not just the one in the test.`
}

const short = (text: string) => (text.length > 60 ? `${text.slice(0, 60)}…` : text)

function minutes(ms: number): string {
  return ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`
}

function list(files: readonly string[]): string {
  const shown = files.slice(0, 3).join(', ')
  return files.length > 3 ? `${shown} and ${files.length - 3} more` : shown
}
