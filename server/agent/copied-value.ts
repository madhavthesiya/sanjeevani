import { filesOf, isTestFile } from './patch-policy.ts'

/**
 * Looks for a fix that recognises the test's input instead of handling it:
 * `price === 200 ? 180 : …`. Such a change is what turns the build green, so taking it away and
 * running the tests again (cause.ts) cannot fault it. Its values give it away. Either
 *
 *   - it writes an input next to its answer, and one line of a test holds that same pair, or
 *   - it asks for exactly one value, and in this repository only tests mention that value.
 *
 * This is a reason to ask a person, not proof: a real fix can name a value for the first time
 * too. docs/cause-check.md has how often that happened in this repository's own history, and
 * the ways of copying an answer that this does not see.
 */
export interface CopiedValue {
  readonly file: string
  /** The literal the code asks for, as the candidate writes it. */
  readonly value: string
  /** The literal beside it that the test expects, when that is what gave it away. */
  readonly answer: string | null
}

/** Lines of the repository holding this text, as `path:line:content`, without the candidate. */
export type SearchBase = (text: string) => Promise<string>

const NUMBER = String.raw`-?\d[\d_]*(?:\.\d+)?(?![\w.])`
const STRING = String.raw`'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|` + '`(?:[^`\\\\$\\n]|\\\\.)*`'
const LITERAL = String.raw`(?<![\w.$'"\x60])(?:${NUMBER}|${STRING})`

/** Where code asks whether something is exactly this value. */
const COMPARED = [
  String.raw`(?:[!=]==?|\bis(?:\s+not)?)\s*(${LITERAL})`,
  String.raw`(${LITERAL})\s*[!=]==?`,
  String.raw`\bcase\s+(${LITERAL})\s*[:,]`,
  String.raw`\.equals\(\s*(${LITERAL})\s*\)`,
  String.raw`(${LITERAL})\.equals\(`,
  String.raw`\[\s*(${LITERAL})\s*\]\.includes\(`,
].map((pattern) => new RegExp(pattern, 'g'))

const ANY_LITERAL = new RegExp(LITERAL, 'g')

/** In so much code that finding one in a test says nothing. So is any single character. */
const COMMON = new Set([
  ...['0', '1', '2', '-1', '10', '100', '1000'],
  ...['string', 'number', 'boolean', 'object', 'function', 'undefined', 'symbol', 'bigint'],
  ...['true', 'false', 'null', 'utf8', 'utf-8'],
])

const COMMENT = /^\s*(\/\/|\/?\*|#)/

/** Text and data that name values without being code that handles them. */
const NOT_CODE = /\.(md|mdx|txt|rst|json|ya?ml|toml|lock|sql|csv|svg|html|snap)$/i
const TEST_DATA = /(^|\/)(__snapshots__|__fixtures__|__mocks__|fixtures?|testdata|test-data)\//

/**
 * The worker's git keeps the last 256 KB of a command's output and drops the rest without a
 * word. A value with this many mentions is no stranger to the code, so past this it counts as
 * known there and only the pair can give it away.
 */
const LONG_SEARCH = 200_000

/** A literal without its quotes. */
function textOf(literal: string): string {
  return /^['"`]/.test(literal) ? literal.slice(1, -1) : literal
}

const isNumber = (literal: string) => /^-?\d/.test(literal)

function telling(literal: string): boolean {
  const text = textOf(literal)
  return !COMMON.has(text) && (isNumber(literal) || text.length > 1)
}

const literalsIn = (code: string) =>
  [...code.matchAll(ANY_LITERAL)].map(([literal]) => literal).filter(telling)

const comparedIn = (code: string) =>
  COMPARED.flatMap((pattern) => [...code.matchAll(pattern)].map((match) => match[1] ?? '')).filter(
    telling,
  )

/** Whether this code holds the literal as a whole value, whichever quotes it uses. */
function holds(code: string, literal: string): boolean {
  const text = textOf(literal)
  return literalsIn(code).some(
    (other) => isNumber(other) === isNumber(literal) && textOf(other) === text,
  )
}

interface Suspect {
  readonly file: string
  readonly value: string
  readonly compared: boolean
  /** Literals added on the same line or the one after. */
  readonly beside: readonly string[]
}

/** The literals a candidate brings in, leaving out any that the lines it replaces had. */
function suspectsIn(source: string): Suspect[] {
  return filesOf(source).flatMap((change) => {
    const file = change.to ?? change.from ?? ''
    if (NOT_CODE.test(file)) return []
    const before = change.removed.join('\n')
    const isNew = (literal: string) => !holds(before, literal)
    return change.edits.flatMap(({ added }) => {
      const lines = added.filter((line) => !COMMENT.test(line))
      const compared = new Set(comparedIn(lines.join('\n')))
      return lines.flatMap((line, index) => {
        const near = literalsIn(`${line}\n${lines[index + 1] ?? ''}`).filter(isNew)
        return literalsIn(line)
          .filter(isNew)
          .map((value) => ({
            file,
            value,
            compared: compared.has(value),
            beside: near.filter((other) => textOf(other) !== textOf(value)),
          }))
      })
    })
  })
}

/** The first value the candidate seems to have taken from a test, or null. */
export async function findCopiedValue(
  source: string,
  search: SearchBase,
): Promise<CopiedValue | null> {
  const seen = new Map<string, Promise<{ tests: string[]; code: boolean }>>()
  const mentions = (value: string) => {
    const text = textOf(value)
    const known = seen.get(text) ?? lookUp(value, search)
    seen.set(text, known)
    return known
  }
  for (const { file, value, compared, beside } of suspectsIn(source)) {
    if (!compared && beside.length === 0) continue
    const { tests, code } = await mentions(value)
    if (tests.length === 0) continue
    const answer = beside.find((other) => tests.some((line) => holds(line, other)))
    if (answer !== undefined) return { file, value, answer }
    if (compared && !code) return { file, value, answer: null }
  }
  return null
}

async function lookUp(value: string, search: SearchBase) {
  const tests: string[] = []
  const found = await search(textOf(value))
  let code = found.length > LONG_SEARCH
  for (const match of found.split('\n')) {
    // A search of a commit, not of the checkout, puts the commit in front.
    const [, path = '', line = ''] = /^(?:HEAD:)?(.+?):\d+:(.*)$/.exec(match) ?? []
    if (!holds(line, value)) continue
    if (isTestFile(path) || TEST_DATA.test(path)) tests.push(line)
    else if (!NOT_CODE.test(path)) code = true
  }
  return { tests, code }
}
