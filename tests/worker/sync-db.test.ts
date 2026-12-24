import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { inArray } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import {
  auditEvents,
  createDb,
  githubInstallations,
  repositories,
  repositoryHealSettings,
  runs,
  securityFindings,
  type Db,
} from '../../server/db/client.ts'
import { ensureJobQueueSchema } from '../../server/api/services/jobs.ts'
import { createPostgresWebhookStore } from '../../server/api/services/webhookStore.ts'
import { createPostgresSyncStore } from '../../server/worker/sync.ts'

/** Skips cleanly when `SANJEEVANI_TEST_DATABASE_URL` is unset (e.g. local Windows dev). */
const url = process.env.SANJEEVANI_TEST_DATABASE_URL

const SCANNED = 'd'.repeat(40)

describe(
  'sync store on Postgres: automatic vulnerability heals',
  { skip: url ? false : 'SANJEEVANI_TEST_DATABASE_URL is not set' },
  () => {
    let database: Db | undefined
    const installationIds: string[] = []
    const repositoryIds: string[] = []

    before(async () => {
      database = createDb(url ?? '')
      await migrate(database, {
        migrationsFolder: path.resolve(import.meta.dirname, '../../server/db/drizzle'),
      })
      await ensureJobQueueSchema(url ?? '')
    })

    after(async () => {
      if (!database) return
      if (repositoryIds.length > 0) {
        await database
          .delete(securityFindings)
          .where(inArray(securityFindings.repositoryId, repositoryIds))
        // Deleting a run keeps its audit rows with no run; other suites read audit rows by time.
        await database
          .delete(auditEvents)
          .where(
            inArray(
              auditEvents.runId,
              database
                .select({ id: runs.id })
                .from(runs)
                .where(inArray(runs.repositoryId, repositoryIds)),
            ),
          )
        await database.delete(runs).where(inArray(runs.repositoryId, repositoryIds))
        await database.delete(repositories).where(inArray(repositories.id, repositoryIds))
      }
      if (installationIds.length > 0) {
        await database
          .delete(githubInstallations)
          .where(inArray(githubInstallations.id, installationIds))
      }
      await database.$client.end()
    })

    async function repository(db: Db): Promise<string> {
      const [installation] = await db
        .insert(githubInstallations)
        .values({
          githubInstallationId: randomInt(10_000_000, 89_999_999),
          accountType: 'User',
          accountLogin: `sync-${randomInt(1, 1_000_000)}`,
        })
        .returning()
      assert.ok(installation)
      installationIds.push(installation.id)
      const [repo] = await db
        .insert(repositories)
        .values({
          installationId: installation.id,
          githubRepoId: randomInt(10_000_000, 89_999_999),
          owner: 'sync-owner',
          name: `sync-repo-${randomInt(1, 1_000_000)}`,
          defaultBranch: 'main',
        })
        .returning()
      assert.ok(repo)
      repositoryIds.push(repo.id)
      return repo.id
    }

    async function finding(db: Db, repositoryId: string, packageName: string): Promise<string> {
      const [row] = await db
        .insert(securityFindings)
        .values({
          repositoryId,
          packageName,
          installedVersion: '1.0.0',
          advisoryId: `GHSA-${packageName}-${randomInt(1, 1_000_000)}`,
          severity: 'high',
          fixedVersion: '1.0.1',
          scannedSha: SCANNED,
        })
        .returning({ id: securityFindings.id })
      assert.ok(row)
      return row.id
    }

    async function run(db: Db, repositoryId: string, idempotencyKey: string, status = 'failed') {
      const id = randomUUID()
      await db.insert(runs).values({
        id,
        repositoryId,
        sourceSha: SCANNED,
        targetBranch: `sanjeevani/${id}`,
        idempotencyKey,
        status,
        kind: 'security',
      } as typeof runs.$inferInsert)
      return id
    }

    it('says which findings already had their heal at the scanned commit', async () => {
      const db = database
      assert.ok(db)
      const repositoryId = await repository(db)
      const tried = await finding(db, repositoryId, 'lodash')
      const fresh = await finding(db, repositoryId, 'axios')
      const retried = await finding(db, repositoryId, 'semver')
      // The sync's own key, taken by a heal that failed and gave the finding back.
      await run(db, repositoryId, `security:${tried}:${SCANNED}`)
      // A key at another commit, and a manual retry key, leave the sync's own key free.
      await run(db, repositoryId, `security:${fresh}:${'e'.repeat(40)}`)
      await run(db, repositoryId, `security:${retried}:${SCANNED}:retry:${randomUUID()}`)

      const store = createPostgresSyncStore(db, createPostgresWebhookStore(db))
      const listed = await store.listFixableFindings?.(repositoryId)

      assert.deepEqual(
        Object.fromEntries((listed ?? []).map((row) => [row.findingId, row.healQueued])),
        { [tried]: true, [fresh]: false, [retried]: false },
      )
    })

    it('admits an automatic heal only with healing on and its daily limit left', async () => {
      const db = database
      assert.ok(db)
      const store = createPostgresSyncStore(db, createPostgresWebhookStore(db))

      const unset = await repository(db)
      assert.equal(await store.admitsAutomaticHeal?.(unset), true, 'healing is on by default')

      const off = await repository(db)
      await db.insert(repositoryHealSettings).values({ repositoryId: off, automatic: false })
      assert.equal(await store.admitsAutomaticHeal?.(off), false)

      const full = await repository(db)
      await db
        .insert(repositoryHealSettings)
        .values({ repositoryId: full, automatic: true, maxHealsPerDay: 1 })
      // A heal that stopped before asking a model anything does not count toward the limit...
      await run(db, full, `limit:${randomUUID()}`, 'failed')
      assert.equal(await store.admitsAutomaticHeal?.(full), true)
      // ...one that reached the repair step does, and uses the only heal of the day.
      const patched = await run(db, full, `limit:${randomUUID()}`, 'failed')
      await db
        .insert(auditEvents)
        .values({ runId: patched, eventType: 'run.patching', payload: { stage: 'patch' } })
      assert.equal(await store.admitsAutomaticHeal?.(full), false)
    })
  },
)
