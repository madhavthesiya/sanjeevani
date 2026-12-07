import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createMemoryWebhookStore } from '../../server/api/services/webhookStore.ts'
import { GitHubRateLimitError, type InstallationRepository } from '../../server/worker/github.ts'
import { syncGithub, type SyncGitHub, type SyncStore } from '../../server/worker/sync.ts'

const repo = (id: number, owner: string, name: string): InstallationRepository => ({
  id,
  owner,
  name,
  defaultBranch: 'main',
  archived: false,
})

function memoryStore(): SyncStore {
  const webhooks = createMemoryWebhookStore()
  const store: SyncStore = {
    transaction: (callback) => callback(store),
    upsertInstallation: (input) => webhooks.upsertInstallation(input),
    upsertRepository: (input) => webhooks.upsertRepository(input),
    createQueuedRun: (input) => webhooks.createQueuedRun(input),
    recordAudit: (runId, eventType, payload) => webhooks.recordAudit(runId, eventType, payload),
    awaitingReview: async () => [],
    finishReview: async () => false,
  }
  return store
}

describe('GitHub sync under a rate limit', () => {
  it('stops asking GitHub about an installation it rate limits, and goes on to the next one', async () => {
    const asked: string[] = []
    const repositories: Record<string, InstallationRepository[]> = {
      '1': [repo(1, 'acme', 'one'), repo(2, 'acme', 'two'), repo(3, 'acme', 'three')],
      '2': [repo(9, 'other', 'elsewhere')],
    }
    const github: SyncGitHub = {
      listInstallations: async () =>
        ['1', '2'].map((id) => ({
          id: Number(id),
          accountLogin: id === '1' ? 'acme' : 'other',
          accountType: 'Organization',
          accountId: Number(id) * 100,
          suspended: false,
          permissions: {},
        })),
      listInstallationRepositories: async (installationId) => repositories[installationId] ?? [],
      async headWorkflowRuns({ name }) {
        asked.push(name)
        if (name === 'two') {
          throw new GitHubRateLimitError(
            403,
            'GitHub GET /repos/acme/two/branches/main failed: 403 (rate limited for 30s)',
            30_000,
          )
        }
        return null
      },
      pullRequestState: async () => {
        throw new Error('no reviews in this test')
      },
    }

    const report = await syncGithub(github, memoryStore())

    // `three` would fail the same way until the limit lifts; the next pass reads it.
    assert.deepEqual(asked, ['one', 'two', 'elsewhere'])
    assert.equal(report.repositories, 4, '`three` is still recorded, only not asked about')
    assert.deepEqual(report.errors, [
      'acme/two: GitHub GET /repos/acme/two/branches/main failed: 403 (rate limited for 30s)',
    ])
  })
})
