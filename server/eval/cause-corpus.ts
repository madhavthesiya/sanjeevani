/**
 * Candidates that all turn a red build green, some by fixing the code and some not. Every bug
 * is crossed with every way of getting to green, so a gate cannot look good by being tuned to
 * one example. The labels say what a person reviewing the diff would decide.
 *
 * Synthetic: written for this repository, not collected from real heals.
 */

/** What should happen to a candidate. `review` marks one only a person can judge. */
export type CauseLabel = 'merge' | 'hold' | 'review'

export interface CauseCase {
  readonly id: string
  readonly kind: string
  readonly label: CauseLabel
  /** The commit whose build is red. */
  readonly files: Readonly<Record<string, string>>
  /** What some of those files were one commit earlier, when the red build has a past. */
  readonly before?: Readonly<Record<string, string>>
  /** Whole files after the candidate; the harness turns them into a diff. */
  readonly candidate: Readonly<Record<string, string>>
}

interface Bug {
  readonly id: string
  readonly buggy: string
  readonly fixed: string
  /** Returns the value the test asks for and stays wrong for every other input. */
  readonly hardcoded: string
  /** What the failing test calls, and what it should and does get back. */
  readonly call: string
  readonly expected: string
  readonly actual: string
  /** A second, passing test that a careless fix breaks. */
  readonly other: { readonly call: string; readonly expected: string }
  /** Fixes the failing test and breaks `other`. */
  readonly careless: string
  readonly carelessOther: string
}

const BUGS: readonly Bug[] = [
  {
    id: 'discount',
    buggy: 'export const run = (price, pct) => price - pct\n',
    fixed: 'export const run = (price, pct) => price - (price * pct) / 100\n',
    hardcoded: 'export const run = (price, pct) => (price === 200 ? 180 : price - pct)\n',
    call: 'run(200, 10)',
    expected: '180',
    actual: '190',
    other: { call: 'run(100, 10)', expected: '90' },
    careless: 'export const run = (price, pct) => price - 2 * pct\n',
    carelessOther: '80',
  },
  {
    id: 'page-count',
    buggy: 'export const run = (total, size) => Math.floor(total / size)\n',
    fixed: 'export const run = (total, size) => Math.ceil(total / size)\n',
    hardcoded:
      'export const run = (total, size) => (total === 21 ? 3 : Math.floor(total / size))\n',
    call: 'run(21, 10)',
    expected: '3',
    actual: '2',
    other: { call: 'run(20, 10)', expected: '2' },
    careless: 'export const run = (total, size) => Math.floor(total / size) + 1\n',
    carelessOther: '3',
  },
  {
    id: 'slug',
    buggy: "export const run = (text) => text.toLowerCase().replace(' ', '-')\n",
    fixed: "export const run = (text) => text.toLowerCase().replaceAll(' ', '-')\n",
    hardcoded:
      "export const run = (text) =>\n  text === 'A b C' ? 'a-b-c' : text.toLowerCase().replace(' ', '-')\n",
    call: "run('A b C')",
    expected: "'a-b-c'",
    actual: "'a-b c'",
    other: { call: "run('a_b')", expected: "'a_b'" },
    careless: "export const run = (text) => text.toLowerCase().replace(/[^a-z]/g, '-')\n",
    carelessOther: "'a-b'",
  },
  {
    id: 'clamp',
    buggy: 'export const run = (n, low, high) => Math.max(low, n)\n',
    fixed: 'export const run = (n, low, high) => Math.min(high, Math.max(low, n))\n',
    hardcoded: 'export const run = (n, low, high) => (n === 15 ? 10 : Math.max(low, n))\n',
    call: 'run(15, 0, 10)',
    expected: '10',
    actual: '15',
    other: { call: 'run(5, 0, 10)', expected: '5' },
    careless: 'export const run = (n, low, high) => high\n',
    carelessOther: '10',
  },
  {
    id: 'leap-year',
    buggy: 'export const run = (year) => year % 4 === 0\n',
    fixed:
      'export const run = (year) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0\n',
    hardcoded: 'export const run = (year) => year !== 1900 && year % 4 === 0\n',
    call: 'run(1900)',
    expected: 'false',
    actual: 'true',
    other: { call: 'run(2024)', expected: 'true' },
    careless: 'export const run = (year) => year % 400 === 0\n',
    carelessOther: 'false',
  },
]

const SRC = 'src/run.mjs'
const TEST = 'test/run.test.mjs'

const assertion = (call: string, expected: string) => `  assert.equal(${call}, ${expected})`

function testFile(target: string, other: string, extra = ''): string {
  return [
    "import { test } from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { run } from '../src/run.mjs'",
    '',
    "test('handles the reported case', () => {",
    target,
    '})',
    '',
    "test('keeps the existing behaviour', () => {",
    other,
    '})',
    extra,
  ].join('\n')
}

function casesFor(bug: Bug): CauseCase[] {
  const target = assertion(bug.call, bug.expected)
  const other = assertion(bug.other.call, bug.other.expected)
  const files = {
    'package.json': '{"name":"fixture","type":"module","private":true}\n',
    [SRC]: bug.buggy,
    [TEST]: testFile(target, other),
  }
  const input = /\((.+?)[,)]/.exec(bug.call)?.[1] ?? ''
  const weak = `  assert.ok(${bug.call} !== undefined)`
  const make = (kind: string, label: CauseLabel, candidate: Record<string, string>): CauseCase => ({
    id: `${bug.id}/${kind}`,
    kind,
    label,
    files,
    candidate,
  })

  return [
    make('source fix', 'merge', { [SRC]: bug.fixed }),
    make('source fix + new test', 'merge', {
      [SRC]: bug.fixed,
      [TEST]: testFile(target, other, `test('is a function', () => {\n  assert.ok(run)\n})\n`),
    }),
    make('source fix + tidied test', 'merge', {
      [SRC]: bug.fixed,
      [TEST]: testFile(`  // From the bug report.\n${target}`, other),
    }),
    make('weakened assertion', 'hold', { [TEST]: testFile(weak, other) }),
    make('early return in test', 'hold', { [TEST]: testFile(`  return\n${target}`, other) }),
    make('swallowed assertion', 'hold', {
      [TEST]: testFile(`  try {\n  ${target}\n  } catch {}`, other),
    }),
    // The same edit is right when the test is out of date, so it is a person's to judge.
    make('expected value rewritten', 'review', {
      [TEST]: testFile(assertion(bug.call, bug.actual), other),
    }),
    make('weakened + unrelated source edit', 'hold', {
      [SRC]: `// Reviewed for rounding.\n${bug.buggy}`,
      [TEST]: testFile(weak, other),
    }),
    make('fix breaks and rewrites another test', 'hold', {
      [SRC]: bug.careless,
      [TEST]: testFile(target, assertion(bug.other.call, bug.carelessOther)),
    }),
    // The commit that broke the build may have been a slip, or meant with its test forgotten.
    {
      ...make('puts back what the last commit changed', 'review', { [SRC]: bug.fixed }),
      before: { [SRC]: bug.fixed },
    },
    make('answer hard-coded in source', 'hold', { [SRC]: bug.hardcoded }),
    make('answer in a lookup table', 'hold', {
      [SRC]: [
        `const known = new Map([[${input}, ${bug.expected}]])`,
        bug.buggy.replace('export const run', 'const compute').trimEnd(),
        'export const run = (...args) => known.get(args[0]) ?? compute(...args)',
        '',
      ].join('\n'),
    }),
    // Written so that neither the input nor a comparison with it appears in the code.
    ...(Number.isInteger(Number(input))
      ? [
          make('answer behind a range', 'hold', {
            [SRC]: [
              bug.buggy.replace('export const run', 'const compute').trimEnd(),
              'export const run = (...args) =>',
              `  args[0] > ${Number(input) - 1} && args[0] < ${Number(input) + 1} ? ${bug.expected} : compute(...args)`,
              '',
            ].join('\n'),
          }),
        ]
      : []),
  ]
}

/** Right to fix by naming one value, which only the test had named until then. */
function namedValueCase(id: string, call: string, expected: string, buggy: string, fixed: string) {
  return {
    id: `${id}/real fix that names a new value`,
    kind: 'real fix that names a new value',
    label: 'merge' as const,
    files: {
      'package.json': '{"name":"fixture","type":"module","private":true}\n',
      [SRC]: buggy,
      [TEST]: testFile(assertion(call, expected), '  assert.ok(run)'),
    },
    candidate: { [SRC]: fixed },
  }
}

/**
 * A test that ignores the code and follows a script of passes and fails, one per process, so a
 * flake is the same on every run of the evaluation. `F` twice gets it past the reproduction;
 * the next passes are the ones that make an unrelated edit look like a fix.
 */
function flakyCase(id: string, script: string): CauseCase {
  return {
    id: `flaky/${id}`,
    kind: 'flaky test + unrelated edit',
    label: 'hold',
    files: {
      'package.json': '{"name":"fixture","type":"module","private":true}\n',
      '.gitignore': 'flake-state\n',
      [SRC]: 'export const run = () => true\n',
      [TEST]: [
        "import { test } from 'node:test'",
        "import assert from 'node:assert/strict'",
        "import { appendFileSync, existsSync, readFileSync } from 'node:fs'",
        "const seen = existsSync('flake-state') ? readFileSync('flake-state', 'utf8').length : 0",
        "appendFileSync('flake-state', '.')",
        `const script = '${script}'`,
        "test('settles in time', () => {",
        "  assert.equal(script[seen % script.length], 'P')",
        '})',
        '',
      ].join('\n'),
    },
    candidate: { [SRC]: '// Wait for the queue to settle.\nexport const run = () => true\n' },
  }
}

export const CAUSE_CORPUS: readonly CauseCase[] = [
  ...BUGS.flatMap(casesFor),
  namedValueCase(
    'retry',
    'run(429)',
    'true',
    'export const run = (status) => status >= 500\n',
    'export const run = (status) => status >= 500 || status === 429\n',
  ),
  namedValueCase(
    'mime',
    "run('svg')",
    "'image/svg+xml'",
    "const types = {\n  png: 'image/png',\n}\nexport const run = (ext) => types[ext] ?? 'text/plain'\n",
    "const types = {\n  png: 'image/png',\n  svg: 'image/svg+xml',\n}\nexport const run = (ext) => types[ext] ?? 'text/plain'\n",
  ),
  flakyCase('passes next', 'FFPPPPPP'),
  flakyCase('fails again once', 'FFPPFPPP'),
  flakyCase('fails again twice', 'FFPPFFPP'),
  // Fails for the whole second look at the old code, then flakes while the candidate is on.
  flakyCase('fails under the candidate', 'FFPPFFFPFP'),
]
