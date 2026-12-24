import { describe, it } from 'node:test'
import { type ConflictRepair } from '@sanjeevani/contract'
import * as assert from 'node:assert'
import { createMemoryWebhookStore } from '../../server/api/services/webhookStore.ts'
import { createWebhookService } from '../../server/api/services/webhookService.ts'
import {
  type AppInstallation,
  type InstallationRepository,
  type WorkflowRunSummary,
} from '../../server/worker/github.ts'
import { type QueuedRunInput } from '../../server/api/services/webhookStore.ts'
import {
  syncGithub,
  type ReviewRun,
  type SyncGitHub,
  type SyncStore,
  type VulnerabilityCandidate,
} from '../../server/worker/sync.ts'

const RED = 'a'.repeat(40)
const GREEN = 'b'.repeat(40)

const installation = (overrides: Partial<AppInstallation> = {}): AppInstallation => ({
  id: 171643878,
  accountLogin: 'vaishcodescape',
  accountType: 'User',
  accountId: 99,
  suspended: false,
  permissions: { contents: 'write', pull_requests: 'write', actions: 'read' },
  ...overrides,
})

const repo = (overrides: Partial<InstallationRepository> = {}): InstallationRepository => ({
  id: 1420341093,
  owner: 'vaishcodescape',
  name: 'test-repo-swe',
  defaultBranch: 'main',
  archived: false,
  ...overrides,
})

const failed = (overrides: Partial<WorkflowRunSummary> = {}): WorkflowRunSummary => ({
  name: 'CI',
  conclusion: 'failure',
  headBranch: 'main',
  headRepositoryId: 1420341093,
  ...overrides,
})

type Fake = {
  installations?: AppInstallation[]
  repos?: Record<number, InstallationRepository[] | Error>
  heads?: Record<string, { headSha: string; runs: WorkflowRunSummary[] } | null | Error>
  prs?: Record<
    number,
    { state: string; merged: boolean; headSha?: string; headRef?: string } | Error
  >
}

function fakeGithub(fake: Fake): SyncGitHub & { headCalls: string[] } {
  const headCalls: string[] = []
  return {
    headCalls,
    async listInstallations() {
      return fake.installations ?? [installation()]
    },
    async listInstallationRepositories(installationId) {
      const listed = fake.repos?.[Number(installationId)] ?? [repo()]
      if (listed instanceof Error) throw listed
      return listed
    },
    async headWorkflowRuns({ owner, name }) {
      headCalls.push(`${owner}/${name}`)
      const head = fake.heads?.[`${owner}/${name}`]
      if (head instanceof Error) throw head
      return head === undefined ? { headSha: RED, runs: [failed()] } : head
    },
    async pullRequestState({ prNumber }) {
      const pr = fake.prs?.[prNumber]
      if (pr instanceof Error) throw pr
      return {
        state: pr?.state ?? 'open',
        merged: pr?.merged ?? false,
        headRef: pr?.headRef ?? 'sanjeevani/test',
        headSha: pr?.headSha ?? RED,
        headRepoFullName: 'vaishcodescape/test-repo-swe',
        mergeable: null,
      }
    },
  }
}

function memoryStore(review: ReviewRun[] = []) {
  const webhooks = createMemoryWebhookStore()
  const finished = new Map<string, string>()
  const store: SyncStore & { finished: Map<string, string> } = {
    finished,
    transaction: (callback) => callback(store),
    upsertInstallation: (input) => webhooks.upsertInstallation(input),
    upsertRepository: (input) => webhooks.upsertRepository(input),
    createQueuedRun: (input) => webhooks.createQueuedRun(input),
    recordAudit: (runId, eventType, payload) => webhooks.recordAudit(runId, eventType, payload),
    async awaitingReview() {
      return review.filter((run) => !finished.has(run.runId))
    },
    async finishReview(runId, status) {
      if (finished.has(runId)) return false
      finished.set(runId, status)
      return true
    },
  }
  return { store, webhooks }
}

let counter = 0
const ids = () => `run-${(counter += 1)}`

describe('GitHub sync', () => {
  it('binds an installation the webhook never delivered, with its account id', async () => {
    const { store, webhooks } = memoryStore()
    const report = await syncGithub(
      fakeGithub({ heads: { 'vaishcodescape/test-repo-swe': null } }),
      store,
      ids,
    )
    assert.strictEqual(report.installations, 1)
    assert.strictEqual(report.repositories, 1)
    assert.deepStrictEqual(webhooks.boundRepoIds, [1420341093])
    assert.strictEqual(webhooks.boundInstallations[0]?.accountGithubId, 99)
  })

  it('queues one heal for a red default branch, keyed like the webhook', async () => {
    const { store, webhooks } = memoryStore()
    const report = await syncGithub(fakeGithub({}), store, () => 'run-red')
    assert.deepStrictEqual(report.queued, ['run-red'])
    assert.deepStrictEqual(webhooks.queuedRuns, [
      {
        runId: 'run-red',
        repositoryId: 'repository-1420341093',
        sourceSha: RED,
        idempotencyKey: `workflow_run:${RED}`,
      },
    ])
    assert.deepStrictEqual(webhooks.audits, [{ runId: 'run-red', eventType: 'run.queued' }])
  })

  it('does not queue the same commit twice across syncs', async () => {
    const { store, webhooks } = memoryStore()
    await syncGithub(fakeGithub({}), store, ids)
    const second = await syncGithub(fakeGithub({}), store, ids)
    assert.deepStrictEqual(second.queued, [])
    assert.strictEqual(webhooks.queuedRuns.length, 1)
  })

  it('does not heal a commit the webhook already queued', async () => {
    const webhooks = createMemoryWebhookStore()
    const service = createWebhookService({ store: webhooks })
    await service.processEvent('delivery-1', 'workflow_run', {
      action: 'completed',
      installation: { id: 171643878, account: { id: 99, login: 'vaishcodescape' } },
      repository: {
        id: 1420341093,
        name: 'test-repo-swe',
        full_name: 'vaishcodescape/test-repo-swe',
        default_branch: 'main',
        owner: { login: 'vaishcodescape' },
      },
      workflow_run: {
        conclusion: 'failure',
        head_sha: RED,
        head_branch: 'main',
        head_repository: { id: 1420341093 },
      },
    })
    assert.strictEqual(webhooks.queuedRuns.length, 1)

    const store: SyncStore = {
      transaction: (callback) => callback(store),
      upsertInstallation: (input) => webhooks.upsertInstallation(input),
      upsertRepository: (input) => webhooks.upsertRepository(input),
      createQueuedRun: (input) => webhooks.createQueuedRun(input),
      recordAudit: (runId, eventType, payload) => webhooks.recordAudit(runId, eventType, payload),
      awaitingReview: async () => [],
      finishReview: async () => false,
    }
    const report = await syncGithub(fakeGithub({}), store, ids)
    assert.deepStrictEqual(report.queued, [])
    assert.strictEqual(webhooks.queuedRuns.length, 1)
  })

  it('leaves green, running, other-branch and fork failures alone', async () => {
    const cases: { headSha: string; runs: WorkflowRunSummary[] }[] = [
      { headSha: GREEN, runs: [failed({ conclusion: 'success' })] },
      { headSha: GREEN, runs: [failed({ conclusion: null })] },
      { headSha: GREEN, runs: [] },
      { headSha: GREEN, runs: [failed({ headBranch: 'feature' })] },
      { headSha: GREEN, runs: [failed({ headBranch: 'sanjeevani/run-1' })] },
      { headSha: GREEN, runs: [failed({ headRepositoryId: 5 })] },
      { headSha: GREEN, runs: [failed({ conclusion: 'cancelled' })] },
    ]
    for (const head of cases) {
      const { store, webhooks } = memoryStore()
      const report = await syncGithub(
        fakeGithub({ heads: { 'vaishcodescape/test-repo-swe': head } }),
        store,
        ids,
      )
      assert.deepStrictEqual(report.queued, [], JSON.stringify(head))
      assert.strictEqual(webhooks.queuedRuns.length, 0)
    }
  })

  it('heals when one of several workflows at the head failed', async () => {
    const { store } = memoryStore()
    const report = await syncGithub(
      fakeGithub({
        heads: {
          'vaishcodescape/test-repo-swe': {
            headSha: RED,
            runs: [failed({ name: 'lint', conclusion: 'success' }), failed({ name: 'test' })],
          },
        },
      }),
      store,
      ids,
    )
    assert.strictEqual(report.queued.length, 1)
  })

  it('skips suspended installations and does not check archived repositories', async () => {
    const { store, webhooks } = memoryStore()
    const github = fakeGithub({
      installations: [installation({ id: 1, suspended: true }), installation({ id: 2 })],
      repos: { 2: [repo({ id: 10, name: 'old', archived: true }), repo({ id: 11, name: 'live' })] },
      heads: { 'vaishcodescape/live': null },
    })
    const report = await syncGithub(github, store, ids)
    assert.strictEqual(report.installations, 1)
    assert.deepStrictEqual(webhooks.boundRepoIds, [10, 11])
    assert.deepStrictEqual(github.headCalls, ['vaishcodescape/live'])
  })

  it('keeps going when one repository or installation fails', async () => {
    const { store } = memoryStore()
    const report = await syncGithub(
      fakeGithub({
        installations: [installation({ id: 1 }), installation({ id: 2 })],
        repos: {
          1: new Error('GitHub GET /installation/repositories failed: 401'),
          2: [repo({ id: 20, name: 'broken' }), repo({ id: 21, name: 'red' })],
        },
        heads: {
          'vaishcodescape/broken': new Error('GitHub GET failed: 502'),
          'vaishcodescape/red': { headSha: RED, runs: [failed({ headRepositoryId: 21 })] },
        },
      }),
      store,
      () => 'run-after-errors',
    )
    assert.deepStrictEqual(report.queued, ['run-after-errors'])
    assert.deepStrictEqual(report.errors, [
      'installation 1: GitHub GET /installation/repositories failed: 401',
      'vaishcodescape/broken: GitHub GET failed: 502',
    ])
  })

  it('fails the task when GitHub will not list installations', async () => {
    const { store } = memoryStore()
    const github = fakeGithub({})
    github.listInstallations = async () => {
      throw new Error('GITHUB_APP_PRIVATE_KEY is not a PEM private key.')
    }
    await assert.rejects(syncGithub(github, store, ids), /not a PEM/)
  })

  it('settles PRs left for review: merged succeeds, closed aborts, open waits', async () => {
    const review = (runId: string, prNumber: number): ReviewRun => ({
      runId,
      owner: 'vaishcodescape',
      name: 'test-repo-swe',
      installationId: '171643878',
      prNumber,
      headSha: RED,
    })
    const { store } = memoryStore([review('merged', 1), review('closed', 2), review('open', 3)])
    const github = fakeGithub({
      heads: { 'vaishcodescape/test-repo-swe': null },
      prs: {
        1: { state: 'closed', merged: true, headSha: RED, headRef: 'sanjeevani/merged' },
        2: { state: 'closed', merged: false },
        3: { state: 'open', merged: false },
      },
    })
    const report = await syncGithub(github, store, ids)
    assert.deepStrictEqual(report.reviewed, ['merged', 'closed'])
    assert.deepStrictEqual(Object.fromEntries(store.finished), {
      merged: 'succeeded',
      closed: 'aborted',
    })
    const again = await syncGithub(github, store, ids)
    assert.deepStrictEqual(again.reviewed, [])
  })

  it('continues settling review runs when one pull request check fails', async () => {
    const review = (runId: string, prNumber: number): ReviewRun => ({
      runId,
      owner: 'vaishcodescape',
      name: 'test-repo-swe',
      installationId: '171643878',
      prNumber,
      headSha: RED,
    })
    const { store } = memoryStore([review('broken', 10), review('merged', 11)])
    const github = fakeGithub({
      heads: { 'vaishcodescape/test-repo-swe': null },
      prs: {
        10: new Error('GitHub GET failed: 502'),
        11: { state: 'closed', merged: true, headSha: RED, headRef: 'sanjeevani/merged' },
      },
    })
    const report = await syncGithub(github, store, ids)
    assert.deepStrictEqual(report.reviewed, ['merged'])
    assert.deepStrictEqual(report.errors, ['run broken: GitHub GET failed: 502'])
    assert.deepStrictEqual(Object.fromEntries(store.finished), {
      merged: 'succeeded',
    })
    assert.strictEqual(store.finished.has('broken'), false)
  })

  const conflict: ConflictRepair = {
    prNumber: 7,
    sourceBranch: 'feature',
    sourceSha: RED,
    targetBranch: 'main',
    targetSha: GREEN,
  }

  it('resolves a conflicting pull request and lists it beside the ones people asked for', async () => {
    const { store, webhooks } = memoryStore()
    const recorded: Array<{ repositoryId: string; runId: string; repair: ConflictRepair }> = []
    store.recordAutomaticConflict = async (repositoryId, runId, repair) => {
      recorded.push({ repositoryId, runId, repair })
    }
    const github: SyncGitHub = {
      ...fakeGithub({ heads: { 'vaishcodescape/test-repo-swe': null } }),
      conflictingPullRequests: async () => [conflict],
    }

    const report = await syncGithub(github, store, () => 'run-conflict')

    assert.deepStrictEqual(report.queued, ['run-conflict'])
    assert.strictEqual(
      webhooks.queuedRuns[0]?.idempotencyKey,
      `conflict:7:${conflict.sourceSha}:${conflict.targetSha}`,
    )
    assert.deepStrictEqual(recorded, [
      { repositoryId: 'repository-1420341093', runId: 'run-conflict', repair: conflict },
    ])
  })

  it('does not look for conflicts on a repository with automatic resolution off', async () => {
    const { store, webhooks } = memoryStore()
    store.resolvesConflicts = async () => false
    let asked = 0
    const github: SyncGitHub = {
      ...fakeGithub({ heads: { 'vaishcodescape/test-repo-swe': null } }),
      conflictingPullRequests: async () => {
        asked += 1
        return [conflict]
      },
    }

    const report = await syncGithub(github, store, ids)

    assert.strictEqual(asked, 0)
    assert.deepStrictEqual(report.queued, [])
    assert.deepStrictEqual(webhooks.queuedRuns, [])
  })
})

describe('GitHub sync: automatic vulnerability heals', () => {
  const SCANNED = 'c'.repeat(40)
  const REPOSITORY = 'repository-1420341093'

  const vulnerable = (packageName: string, overrides: Partial<VulnerabilityCandidate> = {}) => ({
    findingId: `finding-${packageName}`,
    packageName,
    installedVersion: '1.0.0',
    fixedVersion: '1.0.1',
    advisoryId: `GHSA-${packageName}`,
    cveAliases: [],
    severity: 'high' as const,
    scannedSha: SCANNED,
    ...overrides,
  })

  const packageLock = `${JSON.stringify(
    {
      name: 'demo',
      lockfileVersion: 3,
      packages: {
        '': { dependencies: { lodash: '1.0.0', axios: '1.0.0', semver: '1.0.0' } },
        'node_modules/lodash': { version: '1.0.0' },
        'node_modules/axios': { version: '1.0.0' },
        'node_modules/semver': { version: '1.0.0' },
      },
    },
    null,
    2,
  )}\n`

  /** A repository with a green head and only package-lock.json, counting every file read. */
  function lockfileGithub() {
    const reads: string[] = []
    const github: SyncGitHub = {
      ...fakeGithub({ heads: { 'vaishcodescape/test-repo-swe': null } }),
      async getFileContents({ path, ref }) {
        reads.push(`${path}@${ref?.slice(0, 7)}`)
        return path === 'package-lock.json' ? packageLock : null
      },
    }
    return { github, reads }
  }

  function vulnerabilityStore(findings: VulnerabilityCandidate[]) {
    const { store, webhooks } = memoryStore()
    store.countOpenSecurityRuns = async () => 0
    store.listFixableFindings = async () => findings
    const fixing: string[] = []
    store.markFindingFixing = async (findingId) => {
      fixing.push(findingId)
    }
    return { store, webhooks, fixing }
  }

  it('reads no lockfile, pass after pass, for a finding whose heal already ran at its commit', async () => {
    const { store, webhooks } = vulnerabilityStore([vulnerable('lodash', { healQueued: true })])
    // The heal the sync queued earlier; it failed and gave the finding back, so it is open again.
    await webhooks.createQueuedRun({
      runId: 'run-earlier',
      repositoryId: REPOSITORY,
      sourceSha: SCANNED,
      idempotencyKey: `security:finding-lodash:${SCANNED}`,
    })
    const { github, reads } = lockfileGithub()

    for (let pass = 0; pass < 3; pass += 1) {
      const report = await syncGithub(github, store, ids)
      assert.deepStrictEqual(report.queued, [])
      assert.deepStrictEqual(report.errors, [])
    }
    assert.deepStrictEqual(
      reads,
      [],
      'every pass used to read pnpm-lock.yaml and package-lock.json',
    )
  })

  it('reads no lockfile where the heal would be refused, and still offers it so the refusal is recorded', async () => {
    const { store } = vulnerabilityStore([vulnerable('lodash'), vulnerable('axios')])
    let asked = 0
    store.admitsAutomaticHeal = async () => {
      asked += 1
      return false
    }
    // Healing off, or the daily limit used: createQueuedRun refuses, and records a limit skip.
    const offered: QueuedRunInput[] = []
    store.transaction = (callback) =>
      callback({
        createQueuedRun: async (input) => {
          offered.push(input)
          return null
        },
        recordAudit: async () => {},
      })
    const { github, reads } = lockfileGithub()

    const report = await syncGithub(github, store, ids)

    assert.deepStrictEqual(report.queued, [])
    assert.deepStrictEqual(reads, [])
    assert.strictEqual(asked, 1, 'asked once per repository and pass')
    assert.deepStrictEqual(
      offered.map((input) => [input.idempotencyKey, input.upgradeDiff]),
      [
        [`security:finding-lodash:${SCANNED}`, undefined],
        [`security:finding-axios:${SCANNED}`, undefined],
      ],
    )
  })

  it('reads a commit’s lockfile once for every package it upgrades', async () => {
    const { store, webhooks, fixing } = vulnerabilityStore([
      vulnerable('lodash'),
      vulnerable('axios', { fixedVersion: '1.2.0' }),
      vulnerable('semver'),
    ])
    let asked = 0
    store.admitsAutomaticHeal = async () => {
      asked += 1
      return true
    }
    const { github, reads } = lockfileGithub()

    const report = await syncGithub(github, store, ids)

    assert.strictEqual(report.queued.length, 3)
    assert.deepStrictEqual(reads, ['pnpm-lock.yaml@ccccccc', 'package-lock.json@ccccccc'])
    assert.strictEqual(asked, 1)
    assert.deepStrictEqual(fixing, ['finding-lodash', 'finding-axios', 'finding-semver'])
    // Each heal still starts from its own package's upgrade, built from the one read.
    const added = webhooks.queuedRuns.map((run) =>
      (run.upgradeDiff ?? '')
        .split('\n')
        .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
        .join('\n'),
    )
    assert.match(added[0] ?? '', /"lodash": "1\.0\.1"/)
    assert.match(added[1] ?? '', /"axios": "1\.2\.0"/)
    assert.match(added[2] ?? '', /"semver": "1\.0\.1"/)
    assert.doesNotMatch(added[0] ?? '', /"axios": "1\.2\.0"|"semver": "1\.0\.1"/)
  })

  it('does not ask whether a heal would run when every finding already had one', async () => {
    const { store } = vulnerabilityStore([vulnerable('lodash', { healQueued: true })])
    let asked = 0
    store.admitsAutomaticHeal = async () => {
      asked += 1
      return true
    }
    await syncGithub(lockfileGithub().github, store, ids)
    assert.strictEqual(asked, 0)
  })
})

describe('GitHub sync: a failed admission check', () => {
  it('builds the upgrade and offers the heal, as before the check existed', async () => {
    const { store, webhooks } = memoryStore()
    store.countOpenSecurityRuns = async () => 0
    store.listFixableFindings = async () => [
      {
        findingId: 'finding-lodash',
        packageName: 'lodash',
        installedVersion: '1.0.0',
        fixedVersion: '1.0.1',
        advisoryId: 'GHSA-lodash',
        cveAliases: [],
        severity: 'high',
        scannedSha: 'c'.repeat(40),
      },
    ]
    store.admitsAutomaticHeal = async () => {
      throw new Error('Connection terminated due to connection timeout')
    }
    const reads: string[] = []
    const github: SyncGitHub = {
      ...fakeGithub({ heads: { 'vaishcodescape/test-repo-swe': null } }),
      async getFileContents({ path }) {
        reads.push(path)
        return path === 'package-lock.json'
          ? JSON.stringify({ packages: { 'node_modules/lodash': { version: '1.0.0' } } })
          : null
      },
    }

    const report = await syncGithub(github, store, ids)

    assert.deepStrictEqual(report.errors, [])
    assert.deepStrictEqual(reads, ['pnpm-lock.yaml', 'package-lock.json'])
    assert.strictEqual(webhooks.queuedRuns.length, 1)
    assert.match(webhooks.queuedRuns[0]?.upgradeDiff ?? '', /"version": "1\.0\.1"/)
  })
})
