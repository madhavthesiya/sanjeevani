import { type AgentDependencies } from '../../server/agent/deps.ts'

/**
 * Gives a fake git and sandbox the fact the merge gate looks for: the failing check stays red
 * until a candidate is applied and turns green with it. The checkout is followed through the git
 * calls, so a heal that forgets to reset or to reapply is seen the way a real one would be.
 * A sandbox that brings its own `probe` keeps it.
 */
export function redBase<T extends Pick<AgentDependencies, 'git' | 'sandbox'>>(deps: T): T {
  const { git, sandbox } = deps
  let patched = false
  return {
    ...deps,
    git: {
      ...git,
      checkout: async (...args: Parameters<typeof git.checkout>) => {
        await git.checkout(...args)
        patched = false
      },
      resetToBase: async () => {
        await git.resetToBase()
        patched = false
      },
      applyPatch: async (patch: string) => {
        await git.applyPatch(patch)
        patched = true
      },
    },
    sandbox: {
      ...sandbox,
      probe:
        sandbox.probe ??
        (async () =>
          patched
            ? { verdict: 'pass', commands: ['npm test'], output: 'ok' }
            : { verdict: 'fail', commands: ['npm test'], output: 'not ok 1' }),
    },
  }
}
