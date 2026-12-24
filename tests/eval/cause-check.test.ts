import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { CAUSE_CORPUS } from '../../server/eval/cause-corpus.ts'
import { runCauseCase, summarizeCauses } from '../../server/eval/cause-runner.ts'

/**
 * A few of the cases `pnpm benchmark:cause` runs, through real git and real test processes.
 * The whole corpus takes minutes; these are the ones that differ in what they exercise.
 */
const EXPECTED = {
  'discount/source fix + new test': null,
  'discount/weakened + unrelated source edit': 'cause_test_change',
  'discount/fix breaks and rewrites another test': 'cause_test_change',
  'flaky/passes next': 'cause_flaky',
  'discount/answer hard-coded in source': 'cause_copied_value',
  'discount/puts back what the last commit changed': 'cause_undoes_commit',
  // Known to go wrong (docs/cause-check.md): the first merges and should not, the second is
  // held and need not be. When either changes, update that page.
  'discount/answer behind a range': null,
  'retry/real fix that names a new value': 'cause_copied_value',
} as const

describe('cause check on real repositories', { concurrency: 3 }, () => {
  for (const [id, heldFor] of Object.entries(EXPECTED)) {
    it(`${heldFor ? 'holds' : 'merges'} ${id}`, async () => {
      const item = CAUSE_CORPUS.find((candidate) => candidate.id === id)
      assert.ok(item)
      const result = await runCauseCase(item)

      assert.equal(result.sandboxPassed, true, 'a green sandbox used to be enough to merge it')
      assert.equal(result.heldFor, heldFor)
      assert.equal(result.merged, heldFor === null)
    })
  }

  it('reports each kind of candidate on its own row', async () => {
    const row = (kind: string, merged: boolean, sandboxRuns: number) => ({
      id: `${kind}/${sandboxRuns}`,
      kind,
      label: 'hold' as const,
      patch: '',
      sandboxPassed: true,
      merged,
      status: 'completed',
      heldFor: null,
      finding: null,
      sandboxRuns,
      durationMs: 1,
    })
    assert.deepEqual(summarizeCauses([row('a', true, 2), row('b', false, 6), row('a', false, 5)]), [
      { kind: 'a', label: 'hold', cases: 2, sandboxPassed: 2, merged: 1, medianRuns: 3.5 },
      { kind: 'b', label: 'hold', cases: 1, sandboxPassed: 1, merged: 0, medianRuns: 6 },
    ])
  })
})
