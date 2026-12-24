import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  findUndoneCommit,
  pathsBefore,
  readRecentCommits,
  type RecentCommit,
} from '../../server/agent/undone-commit.ts'

const diff = (file: string, removed: readonly string[], added: readonly string[]) =>
  [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    '@@ -1 +1 @@',
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
    '',
  ].join('\n')

const FILE = 'src/shipping.ts'
const commit = (patch: string, sha = 'aaa', subject = 'Raise the limit'): RecentCommit => ({
  sha,
  subject,
  patch,
})
const RAISE = commit(
  diff(FILE, ['// From 5000.', 'return c >= 5000'], ['// From 7500.', 'return c >= 7500']),
)

describe('findUndoneCommit', () => {
  it('finds the live case: the limit set back, under a comment of its own', () => {
    const candidate = diff(
      FILE,
      ['// From 7500.', '  return c >= 7500'],
      ['// From 5000 after discounts.', '  return c >=  5000'],
    )
    assert.deepEqual(findUndoneCommit(candidate, [RAISE]), {
      sha: 'aaa',
      subject: 'Raise the limit',
      file: FILE,
    })
  })

  it('leaves alone a repair that replaces the commit with something new', () => {
    const candidate = diff(FILE, ['return c >= 7500'], ['return c - discount >= 7500'])
    assert.equal(findUndoneCommit(candidate, [RAISE]), null)
  })

  it('weighs a candidate that does more: half put back is enough, less is not', () => {
    const more = (...extra: string[]) => diff(FILE, ['x()'], ['return c >= 5000', ...extra])
    assert.notEqual(findUndoneCommit(more('one()'), [RAISE]), null)
    assert.equal(findUndoneCommit(more('one()', 'two()'), [RAISE]), null)
  })

  it('judges a candidate that only deletes by what it deletes', () => {
    const added = commit(diff(FILE, [], ['log(c)', 'save(c)']))
    assert.notEqual(findUndoneCommit(diff(FILE, ['log(c)'], []), [added]), null)
    assert.equal(findUndoneCommit(diff(FILE, ['old(c)'], []), [added]), null)
  })

  it('does not count the same line in another file, brackets, or a line that only moved', () => {
    assert.equal(findUndoneCommit(diff('src/b.ts', ['x'], ['return c >= 5000']), [RAISE]), null)
    const brackets = commit(diff(FILE, ['})', '}'], ['call()']))
    assert.equal(findUndoneCommit(diff(FILE, ['call()'], ['})', '}', 'other()']), [brackets]), null)
    const moved = commit(diff(FILE, ['a()', 'b()'], ['b()', 'a()']))
    assert.equal(findUndoneCommit(diff(FILE, ['c()'], ['a()']), [moved]), null)
  })

  it('names the newest commit it goes back on, and none when there is no history', () => {
    const older = commit(RAISE.patch, 'bbb', 'Older')
    assert.equal(
      findUndoneCommit(diff(FILE, ['x'], ['return c >= 5000']), [RAISE, older])?.sha,
      'aaa',
    )
    assert.equal(findUndoneCommit(diff(FILE, ['x'], ['return c >= 5000']), []), null)
    assert.equal(findUndoneCommit('', [RAISE]), null)
  })

  it('asks about files by the name they had, and not about new ones', () => {
    const rename =
      'diff --git a/old.ts b/new.ts\nsimilarity index 90%\nrename from old.ts\nrename to new.ts\n'
    const fresh =
      'diff --git a/n.ts b/n.ts\nnew file mode 100644\n--- /dev/null\n+++ b/n.ts\n@@ -0,0 +1 @@\n+n()\n'
    assert.deepEqual(pathsBefore(rename + fresh), ['old.ts'])
  })
})

describe('readRecentCommits', () => {
  it('skips a commit without a parent, which would show whole files as new', async () => {
    const calls: string[] = []
    const commits = await readRecentCommits(
      async (args) => {
        calls.push(args[0] ?? '')
        return args[0] === 'log' ? 'c2\tc1\tSecond\twith a tab\nc1\t\tFirst\n' : `patch ${args[7]}`
      },
      'c2',
      [FILE],
    )
    assert.deepEqual(commits, [{ sha: 'c2', subject: 'Second\twith a tab', patch: 'patch c2' }])
    assert.deepEqual(calls, ['log', 'show'])
  })

  it('asks git nothing when no existing file is changed', async () => {
    const none = await readRecentCommits(() => Promise.reject(new Error('asked')), 'c2', [])
    assert.deepEqual(none, [])
  })
})
