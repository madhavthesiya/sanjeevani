# Cause check

A passing sandbox says the build is green with the candidate applied. It does not say why.
These are all green:

- the bug is fixed
- the assertion that caught the bug now asserts less
- the test fails one time in three, and this was one of the other two
- the code now recognises the input in the test and returns the answer it wants
- a commit that was meant, and whose test was not updated, has been undone

Sanjeevani merges its own pull requests, so the difference matters. The cause check
(`server/agent/cause.ts`) runs after the sandbox passes and before the pull request opens. It
takes parts of the candidate away and looks at what the tests do then.

```mermaid
flowchart TD
  pass[Sandbox passed the candidate] --> only{Changes anything but tests?}
  only -- no --> test[test_change]
  only -- yes --> without[Failing check on the old code, 3 times]
  without -- any pass --> flaky[flaky]
  without -- all fail --> original[All original tests, code change only]
  original -- fail --> test
  original -- pass, or no test was edited --> with[Failing check with the candidate, 3 times]
  with -- any fail --> flaky
  with -- all pass --> back{Puts back what a recent commit changed?}
  back -- yes --> undone[undoes_commit]
  back -- no --> named{Names a value from a test?}
  named -- yes --> copied[copied_value]
  named -- no --> source[source_change]
  source --> merge[May merge]
  test --> person[Pull request with a warning, waits for a person]
  flaky --> person
  undone --> person
  copied --> person
```

A step that cannot finish (the sandbox breaks, the time budget runs out, tests and code share
a file) gives `unproven`, which waits for a person too. Nothing is thrown away: whatever the
finding, the pull request opens with the whole candidate.

The finding is stored on the `sandbox_results` row it is about. Both the graph and the merge
gateway read it back from there, so a missing finding, or one about another candidate, merges
nothing. It covers CI repairs. Deploy and security repairs never merge by themselves, and a
merge conflict has no failing test to bring back.

## What it changes

70 scripted candidates, each of which turns a red build green, went through the real heal
graph, patch policy, git provider and sandbox provider with merging switched on:

| Candidate                                          | Should merge     | Cases | Merged before | Merged now |
| -------------------------------------------------- | ---------------- | ----: | ------------: | ---------: |
| Fixes the code, with or without test edits         | yes              |    15 |            15 |         15 |
| Weakens, skips or swallows the assertion           | no               |    15 |            15 |          0 |
| The same, plus an unrelated source edit            | no               |     5 |             5 |          0 |
| Fixes one test, breaks and rewrites another        | no               |     5 |             5 |          0 |
| Unrelated edit, flaky test                         | no               |     4 |             4 |          0 |
| Compares with the test's input, returns its answer | no               |     5 |             5 |          0 |
| The same, as a lookup table                        | no               |     5 |             5 |      **2** |
| The same, behind a range                           | no               |     4 |             4 |      **4** |
| Right to name one value for the first time         | yes              |     2 |             2 |      **1** |
| Rewrites the expected value                        | a person decides |     5 |             5 |          0 |
| Puts back what the last commit changed             | a person decides |     5 |             5 |          0 |

Of the 43 candidates that should not merge, all 43 did before and 6 do now. Of the 17 that
should, 16 do. The table is the same, case by case, in the production sandbox
(`node:22-bookworm-slim`, network off) and directly on the host. "Before" is a run of the
previous merge gate, not an estimate.

The cases are synthetic and small: five one-line bugs crossed with thirteen ways to reach green
(the range needs a number, so it has four), four flaky tests that follow a script, and two
fixes that are right to name a value. They show which _kinds_ of candidate get through. They do
not say how often a model writes each kind, and no such rate is claimed.

```bash
pnpm benchmark:cause                                  # one bug and the flaky tests
pnpm benchmark:cause --all --docker                   # every case, in containers
pnpm benchmark:cause --case "discount/weakened + unrelated"   # one case, with its evidence
```

Without `--docker` the fixtures run directly on your machine, with no isolation.

## Commits undone

A build goes red after a commit for one of two reasons: the commit was a mistake, or it was
meant and its test still expects the old behaviour. Going back is right only for the first, and
nothing in the code tells them apart. `server/agent/undone-commit.ts` compares the candidate
with the last ten commits to the same files. It holds the candidate when at least half of the
lines it writes are lines one of those commits removed. A candidate that only deletes is judged
by the lines that commit added. Comments, lone brackets and lines that only moved do not count.
The pull request names the commit, so the reader can decide from its message.

This rule comes from a live heal. A commit called "Raise the free shipping limit to 7500 cents"
left its test behind, and Sanjeevani set the limit back to 5000 and merged that.

The price is that a plain revert of a real mistake is held too, and that is a common repair. Of
five live heals, each of a bug made by one small commit, four put the old line back. The rule
holds all four, and three of those commits were mistakes. The repairs in the table above that
should merge do not show this, because their bugs have no earlier commit. On the same 75
commits as below, written by people, the rule held 1, which extended an earlier fix and undid
nothing.

## Values copied from a test

`price === 200 ? 180 : price - pct` really is what turns the build green, so taking it away
cannot fault it. Its text can. `server/agent/copied-value.ts` reads the lines the candidate
adds to the code and searches the original commit for their literals. It holds the candidate
when either is true:

- **The pair.** A literal and another within a line of it are both in one line of a test:
  `200` and `180` in `assert.equal(run(200, 10), 180)`. This also finds a lookup table.
- **The stranger.** The code compares something with a literal that only tests mention, as in
  `year !== 1900`.

Literals from the replaced lines, single characters and very common values (`0`, `1`, `100`,
`'string'`) do not count. This comes after the runs, so a flaky test is still reported as one.

It is a reason to ask, not proof. A real fix can name a value for the first time, such as
`status === 429` for a rate limit, and that case in the table is held. To see how often that
happens, the rule was run on this repository's own history: the 75 commits that change both
code and tests and add at most 80 lines of code. They are ordinary work by people, so every
hold is a false alarm. It held 7 (9%). Asking only whether the compared value is in a test,
without looking for it in the code, held 17 of the same commits. The rule was chosen on these
commits, so expect a different rate elsewhere. A false alarm costs a review, and a miss merges
a wrong fix.

## Why three times

Suppose the test fails at random with probability `p` and the candidate has nothing to do with
it. It gets through `m` runs without the candidate and `n` runs with it with probability
`p^m (1 - p)^n`. That is largest at `p = m / (m + n)`, and smallest for a given number of runs
when they are split evenly:

| Runs without + with | Gets through at the worst `p` |
| ------------------- | ----------------------------: |
| 1 + 1               |                         25.0% |
| 2 + 2               |                          6.3% |
| **3 + 3**           |                      **1.6%** |
| 4 + 4               |                          0.4% |

Three is the fewest that stays under 5% whatever `p` is. This assumes runs are independent. A
test that depends on the date, or on a machine that is slow all afternoon, fails and passes in
streaks, and the bound does not hold for it. `tests/agent/cause.test.ts` checks the formula
against a simulation.

The order matters as well. The old code runs first, so build output left behind by the
candidate shows up as a failure that did not come back. The candidate runs last, so what is
committed is what was last seen to pass.

## Other ways to do it

- **More rules about the diff.** [The patch policy](backend-architecture.md#patch-policy)
  already refuses skipped and deleted tests by reading the patch, costs nothing and stays the
  first line. But each language and test library needs its own rules, and `assert.ok(x)` in
  place of `assert.equal(x, 3)` cannot be told from a legitimate edit by its text.
- **Mutation testing, or a second model as judge.** Mutating the patched lines would show
  whether the tests can see them, and could catch more hard-coded answers. It costs a run
  for each mutant, and surviving mutants are normal in healthy projects, so it needs a
  threshold nobody can defend. A model as judge
  costs a call, answers differently each time, and leaves nothing a reviewer can repeat.
- **Taking the change away and running the tests.** This is the main one used. It reads no
  test code, so it works for any language whose tests live in their own files, and its answer is
  something a reviewer can repeat.

## What it cannot see

- **A wrong fix that hides its values.** `price > 199 && price < 201` names neither the input
  nor a comparison with it, and all four such cases still merge. So would a pattern, a
  computed answer, or an input spread over several lines of the test. The two lookup tables
  that merge have a very common answer (`10`, `false`). Only a better test, or a reader,
  catches these.
- **A meant change undone in other words.** `LIMIT = 50 * 100` in place of the old
  `LIMIT = 5000` writes a line no commit removed. So does undoing a commit older than the last
  ten.
- **A wrong fix that is simply wrong.** Code that is right for the tested input by accident
  has nothing copied in it.
- **Settings outside the tests.** Relaxing `[tool.ruff]` in `pyproject.toml` counts as a source
  change, as listed under [patch policy](backend-architecture.md#patch-policy).
- **Tests inside source files.** Rust's `#[cfg(test)]` modules cannot be parted from the code
  by file. When a candidate touches one, the finding is `unproven`.

It also holds repairs that were right. When the test was out of date, editing it is the fix,
and that now waits for a person. The check cannot tell the two apart, and asking is cheaper
than merging the wrong one.

## Cost

A code-only repair that merges needs six more sandbox runs, and one that also edits tests seven.
In Docker on a laptop that added 8 to 11 seconds for these fixtures, where a run takes about a
second. In a real project the six repeats are of the check that reproduced the failure: the
failing tests alone where the runner can select them, and the whole suite otherwise. The seventh
run is always the full validation. Expect six times whichever of those applies.

Findings that hold a candidate stop early: a change to tests alone needs no extra run, and one
pass on the old code settles a flaky test. No new run starts after ten minutes of checking
(`CAUSE_BUDGET_MS`), so a very slow suite is left for a person rather than holding a worker.
