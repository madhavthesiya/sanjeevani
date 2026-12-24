import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { findCopiedValue } from '../../server/agent/copied-value.ts'

const diff = (file: string, removed: string, added: string) =>
  [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    '@@ -1 +1 @@',
    ...removed.split('\n').map((line) => `-${line}`),
    ...added.split('\n').map((line) => `+${line}`),
    '',
  ].join('\n')

/** `git grep` over a few one-line files. */
const repository = (files: Record<string, string>) => async (text: string) =>
  Object.entries(files)
    .filter(([, line]) => line.includes(text))
    .map(([path, line]) => `${path}:1:${line}`)
    .join('\n')

const find = (added: string, files: Record<string, string>, removed = 'old', file = 'src/run.ts') =>
  findCopiedValue(diff(file, removed, added), repository(files))

const PRICE = { 'test/run.test.ts': 'assert.equal(run(200, 10), 180)' }

describe('findCopiedValue', () => {
  it('finds an input written next to the answer, even when the code uses the input too', async () => {
    const files = { ...PRICE, 'src/http.ts': 'if (status === 200) return body' }
    for (const added of [
      'price === 200 ? 180 : price - pct',
      'if (price === 200)\n  return 180',
      'const known = { 200: 180 }',
      'const known = new Map([[200, 180]])',
      'case 200: return 180',
      'if price == 200: return 180',
    ]) {
      assert.deepEqual(
        await find(added, files),
        { file: 'src/run.ts', value: '200', answer: '180' },
        added,
      )
    }
  })

  it('finds a comparison with a value only tests mention, however it is written', async () => {
    const files = { 'test/run.test.ts': `equal(run(1900), false); equal(run("a b"), false)` }
    for (const [added, value] of [
      ['year !== 1900 && year % 4 === 0', '1900'],
      ['1900 != year', '1900'],
      ['year is not 1900', '1900'],
      ['[1900].includes(year)', '1900'],
      ["text === 'a b'", "'a b'"],
      ["text ===\n  'a b'", "'a b'"],
      ['text.equals("a b")', '"a b"'],
      ["case 'a b':", "'a b'"],
    ] as const) {
      const found = await find(added, files)
      assert.deepEqual(found, { file: 'src/run.ts', value, answer: null }, added)
    }
  })

  it('leaves alone a value the code already knows, in a test or not', async () => {
    const files = {
      'test/a.test.ts': "run('open')",
      'src/state.ts': "type State = 'open' | 'shut'",
    }
    assert.equal(await find("state === 'open'", files), null)
    assert.equal(await find("state === 'ajar'", files), null)
  })

  it('counts neither documents, data nor longer values as the code knowing it', async () => {
    const files = {
      ...PRICE,
      'README.md': 'costs 200',
      'pnpm-lock.yaml': 'x: 200',
      'src/a.ts': 'const wait = 2000 + 1.200 + x200',
    }
    assert.equal((await find('price === 200', files))?.value, '200')
  })

  it('leaves alone what the replaced lines had, comments, and values in every program', async () => {
    assert.equal(await find('price === 200 && ok', PRICE, 'price === 200'), null)
    assert.equal(await find('// price === 200 gives 180', PRICE), null)
    const common = { 'test/a.test.ts': "run(0, 1, 100, '', '/', 'string')" }
    for (const added of [
      'n === 0',
      'n === 100',
      "c === '/'",
      "typeof n === 'string'",
      "c === ''",
    ]) {
      assert.equal(await find(added, common), null, added)
    }
  })

  it('leaves alone a general fix, and values that are not asked about', async () => {
    assert.equal(await find('price - (price * pct) / 100', PRICE), null)
    assert.equal(await find('const limit = 200', PRICE), null)
  })

  it('ignores files that are not code', async () => {
    assert.equal(await find('"price": 200, "total": 180', PRICE, 'old', 'config/a.json'), null)
  })

  it('reads the search of a commit as well as of a checkout', async () => {
    const found = await findCopiedValue(
      diff('src/run.ts', 'old', 'price === 200'),
      async () => 'HEAD:test/run.test.ts:4:run(200)',
    )
    assert.equal(found?.value, '200')
  })

  it('does not call a value a stranger when git may have dropped where the code has it', async () => {
    const tests = 'test/run.test.ts:4:assert.equal(run(77), true)\n'
    const search = async () => tests.repeat(5_000)
    assert.equal(await findCopiedValue(diff('src/run.ts', 'old', 'a === 77'), search), null)

    const pair = async () => 'test/run.test.ts:4:assert.equal(run(77), 55)\n'.repeat(5_000)
    const found = await findCopiedValue(diff('src/run.ts', 'old', 'a === 77 ? 55 : a'), pair)
    assert.equal(found?.answer, '55')
  })

  it('asks for each value once, and passes a failed search on', async () => {
    const asked: string[] = []
    await findCopiedValue(diff('src/run.ts', 'old', 'a === 77\nb === 77'), async (text) => {
      asked.push(text)
      return ''
    })
    assert.deepEqual(asked, ['77'])
    await assert.rejects(
      findCopiedValue(diff('src/run.ts', 'old', 'a === 77'), () =>
        Promise.reject(new Error('git grep failed')),
      ),
      /git grep failed/,
    )
  })
})
