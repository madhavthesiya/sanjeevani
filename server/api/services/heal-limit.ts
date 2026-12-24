import {
  DEFAULT_REPOSITORY_HEAL_SETTINGS,
  HEAL_WINDOW_MS,
  RepositoryHealSettingsSchema,
  healAllowance,
  type RepositoryHealSettings,
} from '@sanjeevani/contract'
import { and, eq, gt, sql, type SQL } from 'drizzle-orm'
import { repositoryHealSettings, runs, type Db } from '../../db/client.ts'

/**
 * Whether a run counts toward its repository's daily heal limit: one still under way, or one
 * that reached the repair step. A run that ended before it, with no failure at the commit, a
 * failed step that cannot be re-run (a deploy that needs secrets), or a failure that did not
 * reproduce, asked no model for anything. It used to count: a repository whose deploy job
 * needed a secret spent a heal on every push and ran out for the day without one repair.
 */
export const countsTowardHealLimit: SQL = sql`(
  ${runs.status} not in ('failed', 'report_only', 'aborted', 'succeeded')
  or exists (
    select 1 from audit_events counted
    where counted.run_id = ${runs.id} and counted.event_type = 'run.patching'
  )
)`

type HealSettingsRow = typeof repositoryHealSettings.$inferSelect

/** A repository's heal settings, or the defaults (healing on) for one that has no row yet. */
export function healSettingsOf(row: HealSettingsRow | undefined): RepositoryHealSettings {
  return RepositoryHealSettingsSchema.parse(
    row
      ? {
          automatic: row.automatic,
          modelSettings: row.modelSettings,
          maxHealsPerDay: row.maxHealsPerDay,
        }
      : DEFAULT_REPOSITORY_HEAL_SETTINGS,
  )
}

/** When the repository's runs that count toward its daily limit, inside the window, began. */
export async function countedHealTimes(
  db: Pick<Db, 'select'>,
  repositoryId: string,
  now: Date,
): Promise<Date[]> {
  const recent = await db
    .select({ createdAt: runs.createdAt })
    .from(runs)
    .where(
      and(
        eq(runs.repositoryId, repositoryId),
        gt(runs.createdAt, new Date(now.getTime() - HEAL_WINDOW_MS)),
        countsTowardHealLimit,
      ),
    )
  return recent.map((row) => row.createdAt)
}

/**
 * Whether an automatic heal of this repository would be admitted now: healing on and its daily
 * limit not used up. It reads without a lock, so the answer can be a moment old; createQueuedRun
 * decides again under its lock. A caller uses it to skip work for a heal that would be refused.
 */
export async function admitsAutomaticHeal(
  db: Pick<Db, 'select'>,
  repositoryId: string,
  now = new Date(),
): Promise<boolean> {
  const [row] = await db
    .select()
    .from(repositoryHealSettings)
    .where(eq(repositoryHealSettings.repositoryId, repositoryId))
    .limit(1)
  const settings = healSettingsOf(row)
  if (!settings.automatic) return false
  return healAllowance(settings, await countedHealTimes(db, repositoryId, now), now).allowed
}
