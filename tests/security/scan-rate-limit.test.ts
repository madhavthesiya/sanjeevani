import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { type Db } from '../../server/db/client.ts'
import { scanSourceCode } from '../../server/security/code-scan.ts'
import {
  createMemorySecurityStore,
  MAX_RATE_LIMIT_WAIT_MS,
  securityScanStep,
} from '../../server/security/scan.ts'
import { GitHubRateLimitError } from '../../server/worker/github.ts'

const SHA = 'a'.repeat(40)

/** Reads a file name straight from the request into fs.readFile: one high-confidence finding. */
const VULNERABLE = `
import fs from 'node:fs/promises'

export async function getFile(req, res) {
  const filename = req.params.file
  const content = await fs.readFile(filename, 'utf8')
  res.send(content)
}
`.trimStart()

const limited = (retryAfterMs: number) =>
  new GitHubRateLimitError(403, 'GitHub GET /repos/acme/x failed: 403 (rate limited)', retryAfterMs)

describe('code scan: batched reads and rate limits', () => {
  const files = Array.from({ length: 120 }, (_, index) => `src/file-${index}.ts`)

  it('reads its files through the batch reader when given one, not file by file', async () => {
    const batches: number[] = []
    let single = 0
    const result = await scanSourceCode({
      filePaths: ['src/routes/files.ts', 'src/safe.ts'],
      getFileContents: async () => {
        single += 1
        return null
      },
      getFileContentsBatch: async (paths) => {
        batches.push(paths.length)
        return new Map(
          paths.map((path) => [
            path,
            path.endsWith('files.ts') ? VULNERABLE : 'export const x = 1\n',
          ]),
        )
      },
    })
    assert.equal(single, 0)
    assert.deepEqual(batches, [2])
    assert.equal(result.status, 'complete')
    assert.equal(result.findings.length, 1)
    assert.equal(result.findings[0]?.file, 'src/routes/files.ts')
  })

  it('asks the batch reader for the capped files in groups', async () => {
    const batches: number[] = []
    const result = await scanSourceCode({
      filePaths: files,
      getFileContents: async () => null,
      getFileContentsBatch: async (paths) => {
        batches.push(paths.length)
        return new Map(paths.map((path) => [path, 'export const x = 1\n']))
      },
    })
    // 100 files at most per scan, 50 per call.
    assert.deepEqual(batches, [50, 50])
    assert.equal(result.meta.filesScanned, 100)
    assert.equal(result.status, 'incomplete', 'files past the cap still make it incomplete')
  })

  it('counts a path the batch found nothing at as skipped, as a missing file was', async () => {
    let single = 0
    const result = await scanSourceCode({
      filePaths: ['src/a.ts', 'src/b.ts'],
      getFileContents: async () => {
        single += 1
        return null
      },
      getFileContentsBatch: async () =>
        new Map([
          ['src/a.ts', 'export const a = 1\n'],
          ['src/b.ts', null],
        ]),
    })
    assert.equal(result.status, 'incomplete')
    assert.equal(result.meta.filesScanned, 1)
    assert.equal(single, 0, 'a file that is not there is not asked for again')
  })

  it('reads a file the batch left out on its own (binary, or cut short at ~512 KB)', async () => {
    const read: string[] = []
    const result = await scanSourceCode({
      filePaths: ['src/routes/files.ts', 'src/a.ts'],
      getFileContents: async (path) => {
        read.push(path)
        return VULNERABLE
      },
      getFileContentsBatch: async () => new Map([['src/a.ts', 'export const a = 1\n']]),
    })
    assert.deepEqual(read, ['src/routes/files.ts'])
    assert.equal(result.status, 'complete')
    assert.equal(result.findings[0]?.file, 'src/routes/files.ts')
  })

  it('throws a rate limit from the batch reader instead of counting the files missing', async () => {
    let calls = 0
    await assert.rejects(
      scanSourceCode({
        filePaths: files,
        getFileContents: async () => null,
        getFileContentsBatch: async () => {
          calls += 1
          throw limited(30_000)
        },
      }),
      GitHubRateLimitError,
    )
    assert.equal(calls, 1, 'the second batch is not asked for')
  })

  it('throws a rate limit met while reading file by file', async () => {
    await assert.rejects(
      scanSourceCode({
        filePaths: ['src/a.ts', 'src/b.ts', 'src/c.ts'],
        getFileContents: async (path) => {
          if (path === 'src/b.ts') throw limited(30_000)
          return 'export const x = 1\n'
        },
      }),
      GitHubRateLimitError,
    )
  })

  it('reads the files one by one when a batch request fails for another reason', async () => {
    const read: string[] = []
    const result = await scanSourceCode({
      filePaths: ['src/a.ts', 'src/b.ts'],
      getFileContents: async (path) => {
        read.push(path)
        return 'export const x = 1\n'
      },
      getFileContentsBatch: async () => {
        throw new Error('GitHub POST /graphql failed: 502')
      },
    })
    assert.deepEqual(read.sort(), ['src/a.ts', 'src/b.ts'])
    assert.equal(result.status, 'complete')
  })

  it('still reports a scanner error when no file can be read at all', async () => {
    const result = await scanSourceCode({
      filePaths: ['src/a.ts', 'src/b.ts'],
      getFileContents: async () => {
        throw new Error('socket hang up')
      },
      getFileContentsBatch: async () => {
        throw new Error('socket hang up')
      },
    })
    assert.equal(result.status, 'scanner_error')
  })
})

describe('nightly security scan under a GitHub rate limit', () => {
  interface Mark {
    readonly repositoryId: string
    readonly status: string
    readonly error: string | null
  }

  type Target = {
    id: string
    githubInstallationId: number
    owner: string
    name: string
    defaultBranch: string
  }
  const target = (name: string, githubInstallationId = 4242, owner = 'acme'): Target => ({
    id: `repo-${name}`,
    githubInstallationId,
    owner,
    name,
    defaultBranch: 'main',
  })
  const oneInstallation = ['one', 'two', 'three'].map((name) => target(name))

  function scanDb(marks: Mark[], repositories: Target[]): Db {
    const query = {
      where: () => ({ limit: () => Promise.resolve(repositories) }),
      then: (
        resolve: (value: typeof repositories) => unknown,
        reject?: (reason: unknown) => unknown,
      ) => Promise.resolve(repositories).then(resolve, reject),
    }
    return {
      insert: () => ({
        values: (row: Mark) => ({
          onConflictDoUpdate: async () => {
            marks.push(row)
          },
        }),
      }),
      select: () => ({ from: () => ({ innerJoin: () => query }) }),
    } as unknown as Db
  }

  /** A GitHub whose branch read for each repository answers from `heads`, in order. */
  function scriptedGithub(heads: Record<string, Array<string | Error>>) {
    const asked: string[] = []
    return {
      asked,
      github: {
        branchHead: async ({ name }: { name: string }) => {
          asked.push(name)
          const next = heads[name]?.shift() ?? SHA
          if (next instanceof Error) throw next
          return next
        },
        getFileContents: async () => null,
        listFiles: async () => [],
      },
    }
  }

  async function nightly(
    heads: Record<string, Array<string | Error>>,
    repositories: Target[] = oneInstallation,
  ) {
    const marks: Mark[] = []
    const slept: number[] = []
    const logged: string[] = []
    const { asked, github } = scriptedGithub(heads)
    await securityScanStep(
      {},
      {
        logger: {
          info: (message) => logged.push(message),
          warn: (message) => logged.push(`warn: ${message}`),
        },
      },
      {
        db: scanDb(marks, repositories),
        store: createMemorySecurityStore(),
        github,
        sleep: async (ms) => {
          slept.push(ms)
        },
      },
    )
    const statuses = (id: string) =>
      marks.filter((mark) => mark.repositoryId === id).map((mark) => mark.status)
    const last = (id: string) => statuses(id).at(-1)
    return { asked, slept, logged, last, statuses }
  }

  it('waits out a short limit and scans the repository it stopped again', async () => {
    const { asked, slept, last, statuses } = await nightly({ two: [limited(30_000)] })

    assert.deepEqual(asked, ['one', 'two', 'two', 'three'])
    assert.deepEqual(slept, [30_000])
    assert.deepEqual(statuses('repo-two'), ['running', 'complete'], 'never shown failed meanwhile')
    assert.equal(last('repo-three'), 'complete')
  })

  it('leaves the rest of an installation untouched on a long limit', async () => {
    const { asked, slept, logged, last } = await nightly({
      two: [limited(MAX_RATE_LIMIT_WAIT_MS + 1)],
    })

    assert.deepEqual(asked, ['one', 'two'])
    assert.deepEqual(slept, [])
    assert.equal(last('repo-two'), 'incomplete', 'the repository the limit cut short says so')
    assert.equal(last('repo-three'), undefined, 'not marked failed: it keeps its last scan')
    assert.ok(logged.includes('warn: security scan left an installation for a GitHub rate limit'))
  })

  it('still scans the other installations when one runs out of requests', async () => {
    const { asked, last } = await nightly({ two: [limited(40 * 60_000)] }, [
      target('one'),
      target('two'),
      target('elsewhere', 7, 'other'),
      target('three'),
    ])

    assert.deepEqual(asked, ['one', 'two', 'elsewhere'])
    assert.equal(last('repo-elsewhere'), 'complete')
    assert.equal(last('repo-three'), undefined)
  })

  it('waits for one repository once, then leaves its installation', async () => {
    const { asked, slept, last } = await nightly({ two: [limited(1_000), limited(1_000)] })

    assert.deepEqual(asked, ['one', 'two', 'two'])
    assert.deepEqual(slept, [1_000])
    assert.equal(last('repo-three'), undefined)
  })

  it('still records any other failure and goes on to the next repository', async () => {
    const { asked, slept, logged, last } = await nightly({ two: [new Error('socket hang up')] })

    assert.deepEqual(asked, ['one', 'two', 'three'])
    assert.deepEqual(slept, [])
    assert.equal(last('repo-two'), 'incomplete')
    assert.equal(last('repo-three'), 'complete')
    assert.ok(logged.includes('security scan failed for repository'))
  })
})
