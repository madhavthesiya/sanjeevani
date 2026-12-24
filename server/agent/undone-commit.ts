import { filesOf } from './patch-policy.ts'

/**
 * Looks for a fix that puts back what a recent commit changed. The build does turn green for it,
 * and because of it, so cause.ts credits it. But the build is red either because that commit was
 * a mistake or because it was meant and its test was not updated, and going back is right only
 * for the first. In a live heal, "Raise the free shipping limit to 7500 cents" was quietly set
 * to 5000 again and merged. Nothing in the code tells the two apart, so a person does.
 */
export interface RecentCommit {
  readonly sha: string
  /** The first line of its message. Written by whoever could push, so it is data, not markup. */
  readonly subject: string
  /** What it changed in the files that were asked for, against its first parent. */
  readonly patch: string
}

export interface UndoneCommit {
  readonly sha: string
  readonly subject: string
  readonly file: string
}

/** How far back to look. A red build is usually the newest commit or the push it came with. */
export const RECENT_COMMITS = 10

/** Comments and lone brackets come back in unrelated edits, so they say nothing. */
const INCIDENTAL = /^(\/\/.*|\/?\*.*|#.*|[\s(){}[\];,]*)$/

const linesOf = (lines: readonly string[]) =>
  lines.map((line) => line.trim().replace(/\s+/g, ' ')).filter((line) => !INCIDENTAL.test(line))

/** What each file gains and loses, leaving out lines that only moved within it. */
function changesIn(patch: string) {
  return filesOf(patch).map((file) => {
    const added = linesOf(file.added)
    const removed = linesOf(file.removed)
    return {
      paths: [file.from, file.to].filter((path): path is string => path !== null),
      added: added.filter((line) => !removed.includes(line)),
      removed: removed.filter((line) => !added.includes(line)),
    }
  })
}

/**
 * The newest commit that at least half of this candidate goes back on, or null. What counts is
 * the lines it writes: replacing a line of that commit with something new is a repair. A
 * candidate that only deletes is judged by what it deletes.
 */
export function findUndoneCommit(
  source: string,
  commits: readonly RecentCommit[],
): UndoneCommit | null {
  const candidate = changesIn(source)
  const adds = candidate.some((file) => file.added.length > 0)
  const total = candidate.reduce((sum, file) => sum + file[adds ? 'added' : 'removed'].length, 0)
  if (total === 0) return null

  for (const commit of commits) {
    const past = changesIn(commit.patch)
    let undone = 0
    let where: string | null = null
    for (const file of candidate) {
      const before = past.filter((change) => change.paths.some((path) => file.paths.includes(path)))
      const known = new Set(before.flatMap((change) => change[adds ? 'removed' : 'added']))
      const count = file[adds ? 'added' : 'removed'].filter((line) => known.has(line)).length
      if (count > 0) where ??= file.paths.at(-1) ?? null
      undone += count
    }
    if (where !== null && undone * 2 >= total) {
      return { sha: commit.sha, subject: commit.subject, file: where }
    }
  }
  return null
}

/** The files a candidate changes, under the names they had before it. */
export function pathsBefore(source: string): string[] {
  return [...new Set(filesOf(source).flatMap((file) => (file.from === null ? [] : [file.from])))]
}

/**
 * Reads the newest commits that touched these files. A commit whose parent is missing is left
 * out: it is the first one, or where a shallow history was cut, and would show whole files as
 * new.
 */
export async function readRecentCommits(
  git: (args: readonly string[]) => Promise<string>,
  sha: string,
  paths: readonly string[],
): Promise<RecentCommit[]> {
  if (paths.length === 0) return []
  const only = ['--', ...paths.map((path) => `:(top,literal)${path}`)]
  const log = await git([
    'log',
    `--max-count=${String(RECENT_COMMITS)}`,
    '--first-parent',
    '--format=%H%x09%P%x09%s',
    sha,
    ...only,
  ])
  const commits: RecentCommit[] = []
  for (const line of log.split('\n')) {
    const [commit = '', parents = '', ...subject] = line.split('\t')
    if (commit === '' || parents === '') continue
    const patch = await git([
      'show',
      '--format=',
      '--first-parent',
      '-m',
      '--no-color',
      '--no-ext-diff',
      '--no-textconv',
      commit,
      ...only,
    ])
    commits.push({ sha: commit, subject: subject.join('\t'), patch })
  }
  return commits
}
