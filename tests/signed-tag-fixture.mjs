import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { repositories } from '../tools/plugin-release-contract.mts'

export function gitTagFixture(scratch, repo, domain, revision = 'HEAD') {
  const file = join(scratch, domain + '-signing')
  const tag = 'plugins-v1.0.0'
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', file])
  const key = readFileSync(file + '.pub', 'utf8').trim().split(' ').slice(0, 2).join(' ')
  const git = (...args) => execFileSync('git', ['-C', repo, ...args])
  const commit = git('rev-parse', revision).toString().trim()
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'gpg.format=ssh',
    '-c', 'user.signingkey=' + file, 'tag', '-s', tag, '-m', 'repository=' + repositories[domain].name, commit)
  const objectId = git('rev-parse', 'refs/tags/' + tag).toString().trim()
  return { source: { tag, objectId, commit }, raw: git('cat-file', 'tag', objectId), key, signingKeyPath: file }
}
