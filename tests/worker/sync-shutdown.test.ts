import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createMemoryWebhookStore } from '../../server/api/services/webhookStore.ts'
import { type InstallationRepository } from '../../server/worker/github.ts'
import { syncStep } from '../../server/worker/index.ts'
import { syncGithub, type SyncGitHub, type SyncStore } from '../../server/worker/sync.ts'

const repo = (id: number, name: string): InstallationRepository => ({
  id,
  owner: 'acme',
  name,
  defaultBranch: 'main',
  archived: false,
})

function memoryStore() {
  const webhooks = createMemoryWebhookStore()
  let reviewsAsked = 0
  const store: SyncStore = {
    transaction: (callback) => callback(store),
    upsertInstallation: (input) => webhooks.upsertInstallation(input),
    upsertRepository: (input) => webhooks.upsertRepository(input),
    createQueuedRun: (input) => webhooks.createQueuedRun(input),
    recordAudit: (runId, eventType, payload) => webhooks.recordAudit(runId, eventType, payload),
    awaitingReview: async () => {
      reviewsAsked += 1
      return []
    },
    finishReview: async () => false,
  }
  return { store, reviewsAsked: () => reviewsAsked }
}

/** A GitHub with three repositories; `onRead` sees each repository the pass asks about. */
function github(onRead: (name: string) => void): SyncGitHub & { asked: string[] } {
  const asked: string[] = []
  return {
    asked,
    listInstallations: async () => [
      {
        id: 1,
        accountLogin: 'acme',
        accountType: 'Organization',
        accountId: 100,
        suspended: false,
        permissions: {},
      },
    ],
    listInstallationRepositories: async () => [repo(1, 'one'), repo(2, 'two'), repo(3, 'three')],
    async headWorkflowRuns({ name }) {
      asked.push(name)
      onRead(name)
      return null
    },
    pullRequestState: async () => {
      throw new Error('no reviews in this test')
    },
  }
}

describe('GitHub sync when the worker shuts down', () => {
  it('stops at the next repository, and leaves reviews to the next worker', async () => {
    const shutdown = new AbortController()
    const { store, reviewsAsked } = memoryStore()
    const client = github((name) => {
      if (name === 'one') shutdown.abort()
    })

    const report = await syncGithub(client, store, undefined, shutdown.signal)

    assert.deepEqual(client.asked, ['one'])
    assert.equal(report.stopped, true)
    assert.equal(reviewsAsked(), 0)
  })

  it('runs the whole pass while the worker keeps running', async () => {
    const { store, reviewsAsked } = memoryStore()
    const client = github(() => {})

    const report = await syncGithub(client, store, undefined, new AbortController().signal)

    assert.deepEqual(client.asked, ['one', 'two', 'three'])
    assert.equal(report.stopped, false)
    assert.equal(reviewsAsked(), 1)
  })

  it('hands graphile-worker’s shutdown signal to the pass and says it stopped', async () => {
    const shutdown = new AbortController()
    shutdown.abort()
    const logged: string[] = []
    const client = github(() => {})

    await syncStep(
      { logger: { info: (message) => logged.push(message) }, abortSignal: shutdown.signal },
      { github: client, store: memoryStore().store },
    )

    assert.deepEqual(client.asked, [])
    assert.deepEqual(logged, ['GitHub sync stopped for a shutdown'])
  })
})

describe('GitHub sync when the worker shuts down mid-repository', () => {
  it('queues no further conflict heal once the shutdown begins', async () => {
    const shutdown = new AbortController()
    const { store } = memoryStore()
    const queued: string[] = []
    store.transaction = (callback) =>
      callback({
        createQueuedRun: async (input) => {
          queued.push(input.idempotencyKey)
          shutdown.abort()
          return input.runId
        },
        recordAudit: async () => {},
      })
    const conflict = (prNumber: number) => ({
      prNumber,
      sourceBranch: `feature-${prNumber}`,
      sourceSha: 'a'.repeat(40),
      targetBranch: 'main',
      targetSha: 'b'.repeat(40),
    })
    const client: SyncGitHub = {
      ...github(() => {}),
      listInstallationRepositories: async () => [repo(1, 'one')],
      conflictingPullRequests: async () => [conflict(7), conflict(8)],
    }

    const report = await syncGithub(client, store, undefined, shutdown.signal)

    assert.deepEqual(queued, [`conflict:7:${'a'.repeat(40)}:${'b'.repeat(40)}`])
    assert.equal(report.stopped, true)
  })
})
