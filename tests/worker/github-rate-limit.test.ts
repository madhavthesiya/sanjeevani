import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { describe, it } from 'node:test'
import {
  createGitHubClient,
  GitHubApiError,
  GitHubRateLimitError,
  rateLimitWaitMs,
  type FetchLike,
} from '../../server/worker/github.ts'

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})
const config = { appId: '12345', privateKey, apiBaseUrl: 'https://api.github.test' }
const NOW = Date.UTC(2026, 11, 7, 2, 5)
const SHA = 'a'.repeat(40)

type Route = (url: string, init?: RequestInit) => Response

/** Answers by the first route whose key the URL contains, and records every request. */
function stubFetch(routes: Record<string, Route>) {
  const calls: { url: string; init?: RequestInit }[] = []
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, ...(init ? { init } : {}) })
    const route = Object.entries(routes).find(([path]) => url.includes(path))?.[1]
    return route ? route(url, init) : new Response('not found', { status: 404 })
  }
  return { calls, fetchImpl }
}

/** The client's batch reader, which a GitHub App client always has. */
function batchReader(client: ReturnType<typeof createGitHubClient>) {
  const read = client.getFileContentsBatch
  assert.ok(read)
  return read
}

/** An installation token per installation id, cached for an hour of mocked time. */
const tokens: Route = (url) =>
  Response.json({
    token: `ghs_installation_${/installations\/(\d+)\//.exec(url)?.[1]}`,
    expires_at: new Date(NOW + 3_600_000).toISOString(),
  })

const head = () => Response.json({ commit: { sha: SHA } })

function sentTo(calls: { url: string }[], path: string): number {
  return calls.filter((call) => call.url.endsWith(path)).length
}

describe('GitHub client under a rate limit', () => {
  it('sends nothing more on a token GitHub rate limited, until the time it named', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW })
    const { calls, fetchImpl } = stubFetch({
      '/access_tokens': tokens,
      '/branches/main': () =>
        new Response('{"message":"You have exceeded a secondary rate limit"}', {
          status: 403,
          headers: { 'retry-after': '30' },
        }),
    })
    const client = createGitHubClient(config, fetchImpl)
    const read = () =>
      client.branchHead({ installationId: '99', owner: 'acme', name: 'demo', branch: 'main' })

    await assert.rejects(read(), (error: unknown) => {
      assert.ok(error instanceof GitHubRateLimitError)
      assert.ok(error instanceof GitHubApiError, 'callers that handle GitHubApiError still do')
      assert.equal(error.status, 403)
      assert.equal(error.retryAfterMs, 30_000)
      return true
    })
    await assert.rejects(read(), /not sent: rate limited for 30s more/)
    t.mock.timers.tick(29_000)
    await assert.rejects(read(), /not sent: rate limited for 1s more/)
    assert.equal(sentTo(calls, '/branches/main'), 1)

    t.mock.timers.tick(1_000)
    await assert.rejects(read(), /failed: 403 \(rate limited for 30s\)/)
    assert.equal(sentTo(calls, '/branches/main'), 2, 'sent again once the wait is over')
  })

  it('limits only the installation GitHub refused', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW })
    const { fetchImpl } = stubFetch({
      '/access_tokens': tokens,
      '/branches/main': (_url, init) =>
        (init?.headers as Record<string, string>).authorization === 'Bearer ghs_installation_1'
          ? new Response(null, { status: 429 })
          : head(),
    })
    const client = createGitHubClient(config, fetchImpl)
    const read = (installationId: string) =>
      client.branchHead({ installationId, owner: 'acme', name: 'demo', branch: 'main' })

    await assert.rejects(read('1'), GitHubRateLimitError)
    assert.equal(await read('2'), SHA)
  })

  it('limits REST and GraphQL apart, as GitHub budgets them', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW })
    let restLimited = false
    const { calls, fetchImpl } = stubFetch({
      '/access_tokens': tokens,
      '/graphql': () =>
        Response.json(
          { errors: [{ type: 'RATE_LIMITED' }] },
          {
            headers: {
              'x-ratelimit-remaining': '0',
              'x-ratelimit-reset': String(NOW / 1_000 + 3_000),
            },
          },
        ),
      '/branches/main': () =>
        restLimited
          ? new Response(null, { status: 429, headers: { 'retry-after': '60' } })
          : head(),
    })
    const client = createGitHubClient(config, fetchImpl)
    const rest = () =>
      client.branchHead({ installationId: '99', owner: 'acme', name: 'demo', branch: 'main' })
    const graph = () =>
      batchReader(client)({
        installationId: '99',
        owner: 'acme',
        name: 'demo',
        paths: ['src/a.ts'],
        ref: SHA,
      })

    await assert.rejects(graph(), GitHubRateLimitError)
    assert.equal(await rest(), SHA, 'REST still has its own requests left')

    restLimited = true
    await assert.rejects(rest(), GitHubRateLimitError)
    await assert.rejects(rest(), /not sent/)
    await assert.rejects(graph(), /not sent/, 'and GraphQL is still waiting for its own reset')
    assert.equal(sentTo(calls, '/graphql'), 1)
  })

  it('holds back a token minted while its installation waits', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW })
    let minted = 0
    const { calls, fetchImpl } = stubFetch({
      '/access_tokens': () =>
        Response.json({
          token: `ghs_installation_99_${(minted += 1)}`,
          expires_at: new Date(NOW + 3_600_000).toISOString(),
        }),
      '/branches/main': () =>
        new Response(null, { status: 429, headers: { 'retry-after': '600' } }),
    })
    const client = createGitHubClient(config, fetchImpl)
    const read = () =>
      client.branchHead({ installationId: '99', owner: 'acme', name: 'demo', branch: 'main' })

    await assert.rejects(read(), GitHubRateLimitError)
    // The cached token is dropped (it expired, or GitHub revoked it) and a new one is minted.
    client.invalidateInstallationToken('99')
    await assert.rejects(read(), /not sent: rate limited/)
    assert.equal(minted, 2)
    assert.equal(sentTo(calls, '/branches/main'), 1)
  })

  it('keeps a 403 that names no limit as a permission error, and sends the next request', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW })
    const { calls, fetchImpl } = stubFetch({
      '/access_tokens': tokens,
      '/branches/main': () =>
        new Response('{"message":"Resource not accessible by integration"}', {
          status: 403,
          headers: { 'x-ratelimit-remaining': '4321' },
        }),
    })
    const client = createGitHubClient(config, fetchImpl)
    const read = () =>
      client.branchHead({ installationId: '99', owner: 'acme', name: 'demo', branch: 'main' })

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await assert.rejects(read(), (error: unknown) => {
        assert.ok(error instanceof GitHubApiError)
        assert.ok(!(error instanceof GitHubRateLimitError))
        assert.equal(error.message, 'GitHub GET /repos/acme/demo/branches/main failed: 403')
        return true
      })
    }
    assert.equal(sentTo(calls, '/branches/main'), 2)
  })
})

describe('reading how long GitHub asked to wait', () => {
  const wait = (status: number, headers: Record<string, string> = {}, body = '') =>
    rateLimitWaitMs(new Response(body, { status, headers }), NOW)

  it('takes retry-after in seconds or as a date', async () => {
    assert.equal(await wait(403, { 'retry-after': '45' }), 45_000)
    assert.equal(await wait(429, { 'retry-after': new Date(NOW + 90_000).toUTCString() }), 90_000)
  })

  it('waits for a used-up hour until x-ratelimit-reset', async () => {
    assert.equal(
      await wait(403, {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(NOW / 1_000 + 600),
      }),
      600_000,
    )
  })

  it('waits a minute for a limit that names no time, as GitHub advises', async () => {
    assert.equal(await wait(429), 60_000)
    assert.equal(
      await wait(403, {}, '{"message":"You have exceeded a secondary rate limit."}'),
      60_000,
    )
  })

  it('is not a rate limit for other statuses or a plain 403', async () => {
    assert.equal(await wait(403, {}, '{"message":"Must have admin rights to Repository."}'), null)
    assert.equal(await wait(404, { 'retry-after': '30' }), null)
    assert.equal(await wait(500, { 'x-ratelimit-remaining': '0' }), null)
  })

  it('keeps a wait between a second and an hour', async () => {
    assert.equal(await wait(403, { 'retry-after': '0' }), 1_000)
    assert.equal(
      await wait(403, {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(NOW / 1_000 + 86_400),
      }),
      61 * 60_000,
    )
  })
})

describe('reading many files at a commit through GraphQL', () => {
  type Variables = Record<string, string>

  /** A GraphQL endpoint holding `files`; `truncated` files are cut, like GitHub's 512 KB limit. */
  /** `null` text stands for a file GitHub reads as binary. */
  function graphql(files: Record<string, string | null>, truncated: readonly string[] = []) {
    const requests: { query: string; variables: Variables }[] = []
    const route: Route = (_url, init) => {
      const { query, variables } = JSON.parse(String(init?.body)) as {
        query: string
        variables: Variables
      }
      requests.push({ query, variables })
      const repository: Record<string, unknown> = {}
      for (const [key, expression] of Object.entries(variables)) {
        if (!/^p\d+$/.test(key)) continue
        const path = expression.slice(SHA.length + 1)
        repository[`f${key.slice(1)}`] =
          path === 'src'
            ? {} // A tree: the Blob fragment selects nothing.
            : path in files
              ? { isTruncated: truncated.includes(path), text: files[path] }
              : null
      }
      return Response.json({ data: { repository } })
    }
    return { requests, route }
  }

  it('reads up to 25 files per request, passing every path as a variable', async () => {
    const paths = Array.from({ length: 30 }, (_, index) => `src/file-${index}.ts`)
    const { requests, route } = graphql(
      Object.fromEntries(paths.map((path) => [path, `// ${path}\n`])),
    )
    const { fetchImpl } = stubFetch({ '/access_tokens': tokens, '/graphql': route })
    const client = createGitHubClient(config, fetchImpl)

    const contents = await batchReader(client)({
      installationId: '99',
      owner: 'acme',
      name: 'demo',
      paths,
      ref: SHA,
    })

    assert.deepEqual(
      requests.map((request) => Object.keys(request.variables).length - 2),
      [25, 5],
    )
    assert.equal(requests[0]?.variables.p0, `${SHA}:src/file-0.ts`)
    assert.ok(requests.every((request) => !request.query.includes('src/file')))
    assert.equal(contents.size, 30)
    assert.equal(contents.get('src/file-29.ts'), '// src/file-29.ts\n')
  })

  it('maps a missing path or a directory to null, and leaves out what it cannot read whole', async () => {
    const { route } = graphql({ 'src/ok.ts': 'ok', 'src/huge.ts': 'cut', 'src/odd.ts': null }, [
      'src/huge.ts',
    ])
    const { fetchImpl } = stubFetch({ '/access_tokens': tokens, '/graphql': route })
    const client = createGitHubClient(config, fetchImpl)

    const contents = await batchReader(client)({
      installationId: '99',
      owner: 'acme',
      name: 'demo',
      paths: ['src/ok.ts', 'src/huge.ts', 'src/odd.ts', 'src/gone.ts', 'src'],
      ref: SHA,
    })

    // A text cut at ~512 KB or a binary file is the caller's to read on its own.
    assert.deepEqual(Object.fromEntries(contents), {
      'src/ok.ts': 'ok',
      'src/gone.ts': null,
      src: null,
    })
  })

  it('asks GitHub Enterprise Server for GraphQL at /api/graphql, not under /api/v3', async () => {
    const { route } = graphql({ 'src/ok.ts': 'ok' })
    const { calls, fetchImpl } = stubFetch({ '/access_tokens': tokens, '/graphql': route })
    const client = createGitHubClient(
      { ...config, apiBaseUrl: 'https://ghe.test/api/v3' },
      fetchImpl,
    )

    await batchReader(client)({
      installationId: '99',
      owner: 'acme',
      name: 'demo',
      paths: ['src/ok.ts'],
      ref: SHA,
    })

    assert.deepEqual(
      calls.map((call) => call.url),
      [
        'https://ghe.test/api/v3/app/installations/99/access_tokens',
        'https://ghe.test/api/graphql',
      ],
    )
  })

  it('treats a RATE_LIMITED answer as a rate limit, though GraphQL sends it with a 200', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW })
    const { calls, fetchImpl } = stubFetch({
      '/access_tokens': tokens,
      '/graphql': () =>
        Response.json(
          { errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] },
          {
            headers: {
              'x-ratelimit-remaining': '0',
              'x-ratelimit-reset': String(NOW / 1_000 + 120),
            },
          },
        ),
    })
    const client = createGitHubClient(config, fetchImpl)
    const read = () =>
      batchReader(client)({
        installationId: '99',
        owner: 'acme',
        name: 'demo',
        paths: ['src/a.ts'],
        ref: SHA,
      })

    await assert.rejects(read(), (error: unknown) => {
      assert.ok(error instanceof GitHubRateLimitError)
      assert.equal(error.retryAfterMs, 120_000)
      return true
    })
    await assert.rejects(read(), /not sent/)
    assert.equal(sentTo(calls, '/graphql'), 1)
  })

  it('reads only at a full commit SHA', async () => {
    const { fetchImpl } = stubFetch({ '/access_tokens': tokens })
    const client = createGitHubClient(config, fetchImpl)
    await assert.rejects(
      batchReader(client)({
        installationId: '99',
        owner: 'acme',
        name: 'demo',
        paths: ['src/a.ts'],
        ref: 'main',
      }),
      /Expected a full commit SHA/,
    )
  })
})
