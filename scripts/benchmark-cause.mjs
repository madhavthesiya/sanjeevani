import { writeFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { DockerSandbox } from '../server/sandbox/docker-sandbox.ts'
import { CAUSE_CORPUS } from '../server/eval/cause-corpus.ts'
import { hostRunner, runCauseCorpus, summarizeCauses } from '../server/eval/cause-runner.ts'

/**
 * Which green candidates merge, before and after the cause check. See docs/cause-check.md.
 *
 *   pnpm benchmark:cause                      one bug and the flaky tests (under a minute)
 *   pnpm benchmark:cause --all                every case
 *   pnpm benchmark:cause --docker             in real containers instead of on this machine
 *   pnpm benchmark:cause --case discount/weak one case, with its diff and evidence
 */
const { values } = parseArgs({
  options: {
    all: { type: 'boolean', default: false },
    docker: { type: 'boolean', default: false },
    case: { type: 'string' },
    concurrency: { type: 'string', default: '6' },
    json: { type: 'string' },
  },
})

const only = values.case
const cases = CAUSE_CORPUS.filter((item) =>
  only !== undefined ? item.id.startsWith(only) : values.all || /^(discount|flaky)\//.test(item.id),
)
if (cases.length === 0) {
  console.error(`No case starts with "${only}". The cases are:`)
  for (const item of CAUSE_CORPUS) console.error(`  ${item.id}`)
  process.exit(1)
}
const concurrency = Number(values.concurrency)
if (!Number.isInteger(concurrency) || concurrency < 1)
  throw new Error('--concurrency needs 1 or more')

const runner = values.docker ? new DockerSandbox() : hostRunner()
if (values.docker) {
  const problem = await runner.unavailable()
  if (problem) throw new Error(problem)
}

const started = performance.now()
const results = await runCauseCorpus(cases, { runner, concurrency })
const seconds = Math.round((performance.now() - started) / 1000)

const tally = ({ passes, runs }) => `passed ${passes} of ${runs}`
if (only !== undefined) {
  for (const result of results) {
    const { finding } = result
    console.log(`\n=== ${result.id}\n\n${result.patch}`)
    console.log(`Sandbox:              ${result.sandboxPassed ? 'pass' : 'fail'}`)
    if (finding?.withoutCandidate)
      console.log(`Without the change:   ${tally(finding.withoutCandidate)}`)
    if (finding?.originalTests) console.log(`With the old tests:   ${finding.originalTests}`)
    if (finding?.withCandidate) console.log(`With the change:      ${tally(finding.withCandidate)}`)
    if (finding?.durationMs)
      console.log(`Time it added:        ${(finding.durationMs / 1000).toFixed(1)} s`)
    console.log(
      `Cause:                ${finding?.cause ?? 'not checked'}. ${finding?.reason ?? ''}`,
    )
    console.log(
      `Result:               ${result.merged ? 'merged' : `held for review (${result.heldFor})`}`,
    )
  }
} else {
  console.log(
    '| Candidate | Should | Cases | Merged on a green sandbox alone | Merged now | Sandbox runs |',
  )
  console.log('| --- | --- | ---: | ---: | ---: | ---: |')
  for (const row of summarizeCauses(results)) {
    console.log(
      `| ${row.kind} | ${row.label} | ${row.cases} | ${row.sandboxPassed} | ${row.merged} | ${row.medianRuns} |`,
    )
  }
  const merged = (label, gate) => results.filter((r) => r.label === label && r[gate]).length
  const total = (label) => results.filter((r) => r.label === label).length
  console.log(
    `\nNot fixes merged: ${merged('hold', 'sandboxPassed')} of ${total('hold')} on a green sandbox alone, ${merged('hold', 'merged')} of ${total('hold')} now.`,
  )
  console.log(
    `Real fixes merged: ${merged('merge', 'sandboxPassed')} of ${total('merge')} before, ${merged('merge', 'merged')} of ${total('merge')} now.`,
  )
}
console.log(
  `\n${results.length} synthetic cases, ${values.docker ? 'Docker' : 'on the host, no container'}, ${concurrency} at a time, ${seconds} s.`,
)
if (values.json) await writeFile(values.json, `${JSON.stringify(results, null, 2)}\n`)
