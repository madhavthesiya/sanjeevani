import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  GithubInstallUrlSchema,
  GithubOwnerSchema,
  GithubRepoNameSchema,
} from '@sanjeevani/contract'
import {
  BadResponseError,
  githubInstallUrl,
  githubRepositoryRef,
  installationStatus,
} from '../../apps/desktop/src/main/validate.mts'

const INSTALL = 'https://github.com/apps/sanjeevani-ci/installations/new'

describe('githubInstallUrl', () => {
  it('returns the install page and the App slug in it', () => {
    assert.deepEqual(githubInstallUrl({ url: INSTALL }), { url: INSTALL, appSlug: 'sanjeevani-ci' })
  })

  it('refuses anything that is not the GitHub Apps install page', () => {
    const refused = [
      'http://github.com/apps/sanjeevani-ci/installations/new',
      'https://github.com.evil.example/apps/sanjeevani-ci/installations/new',
      'https://evil.example/https://github.com/apps/sanjeevani-ci/installations/new',
      'https://github.com/apps/sanjeevani-ci/installations/new?next=https://evil.example',
      'https://github.com/apps/sanjeevani-ci/installations/new#x',
      'https://github.com/apps/../login/installations/new',
      'https://github.com/apps/Sanjeevani/installations/new',
      'https://user@github.com/apps/sanjeevani-ci/installations/new',
      'https://github.com/apps/sanjeevani-ci/installations/new\n',
      'file:///etc/passwd',
      'x-apple.systempreferences:com.apple.preference.security',
      '',
    ]
    for (const url of refused) {
      assert.throws(() => githubInstallUrl({ url }), BadResponseError, url)
    }
    assert.throws(() => githubInstallUrl(null), BadResponseError)
    assert.throws(() => githubInstallUrl({}), BadResponseError)
    assert.throws(() => githubInstallUrl({ url: 42 }), BadResponseError)
  })

  it('refuses a slug longer than GitHub allows', () => {
    const url = `https://github.com/apps/${'a'.repeat(101)}/installations/new`
    assert.throws(() => githubInstallUrl({ url }), BadResponseError)
  })

  it('accepts exactly what the contract accepts', () => {
    const samples = [
      INSTALL,
      'https://github.com/apps/a/installations/new',
      'https://github.com/apps/a-b-c9/installations/new',
      'https://github.com/apps/-a/installations/new',
      'https://github.com/apps/a--b/installations/new',
      'https://github.com/apps/a/installations/new/',
      'https://www.github.com/apps/a/installations/new',
    ]
    for (const url of samples) {
      const main = (() => {
        try {
          githubInstallUrl({ url })
          return true
        } catch {
          return false
        }
      })()
      assert.equal(main, GithubInstallUrlSchema.safeParse({ url }).success, url)
    }
  })
})

describe('githubRepositoryRef', () => {
  it('passes one owner and one repository name through unchanged', () => {
    assert.deepEqual(githubRepositoryRef('vaishcodescape', 'sanjeevani'), {
      owner: 'vaishcodescape',
      name: 'sanjeevani',
    })
  })

  it('agrees with the contract about what an owner and a name are', () => {
    const owners = [
      'octo-cat',
      'a',
      'a'.repeat(39),
      'a'.repeat(40),
      '-a',
      'a-',
      'a--b',
      'a/b',
      '..',
      '',
    ]
    const names = [
      'sanjeevani',
      '.github',
      'repo.git',
      'a b',
      'a/b',
      '_x',
      'x'.repeat(100),
      'x'.repeat(101),
      '',
    ]
    const accepts = (owner: unknown, name: unknown): boolean => {
      try {
        githubRepositoryRef(owner, name)
        return true
      } catch {
        return false
      }
    }
    for (const owner of owners) {
      assert.equal(accepts(owner, 'sanjeevani'), GithubOwnerSchema.safeParse(owner).success, owner)
    }
    for (const name of names) {
      assert.equal(accepts('octocat', name), GithubRepoNameSchema.safeParse(name).success, name)
    }
  })

  it('refuses anything that is not text', () => {
    assert.throws(() => githubRepositoryRef(undefined, 'sanjeevani'), /owner\/name/)
    assert.throws(
      () => githubRepositoryRef('octocat', { toString: () => 'sanjeevani' }),
      /owner\/name/,
    )
    assert.throws(() => githubRepositoryRef(['octocat'], 'sanjeevani'), /owner\/name/)
  })
})

describe('installationStatus', () => {
  it('keeps the owner, the name and the default branch', () => {
    assert.deepEqual(
      installationStatus({ owner: 'octocat', name: 'sanjeevani', defaultBranch: 'main', extra: 1 }),
      { owner: 'octocat', name: 'sanjeevani', defaultBranch: 'main' },
    )
  })

  it('refuses a body that is not an installation', () => {
    assert.throws(() => installationStatus(null), BadResponseError)
    assert.throws(
      () => installationStatus({ owner: 'octocat', name: 'sanjeevani' }),
      BadResponseError,
    )
    assert.throws(
      () => installationStatus({ owner: 'a/b', name: 'sanjeevani', defaultBranch: 'main' }),
      BadResponseError,
    )
    assert.throws(
      () => installationStatus({ owner: 'octocat', name: 'sanjeevani', defaultBranch: '' }),
      BadResponseError,
    )
  })
})
