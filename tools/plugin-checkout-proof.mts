import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { stripVTControlCharacters } from 'node:util'
import { integer, sha } from './plugin-release-contract.mts'

export type CheckoutStep = { run: number; attempt: number; step: number; workflow: string }
export type CheckoutProof = CheckoutStep & { commit: string; object: string; sourceObject: string }

export function pluginCheckoutFromLog(log: string, repository: string, pull: number) {
  const lines = stripVTControlCharacters(log).split(/\r?\n/u)
  const source = lines.findIndex(line => line.endsWith(`Syncing repository: ${repository}`))
  const first = lines.findIndex(line => /Run actions\/checkout@[a-f0-9]{40}$/u.test(line))
  if (first < 0 || source <= first || !lines.slice(first, source).some(line => line.endsWith('path: source'))) return
  const next = lines.findIndex((line, index) => index > source && line.includes('Syncing repository: '))
  const checkout = lines.slice(source + 1, next < 0 ? undefined : next)
  const ref = `refs/remotes/pull/${pull}/merge`
  const fetched = checkout.flatMap(line => {
    const match = /\[command\](?:\S+\/)?git .*\bfetch\b.* origin \+([0-9a-f]{40}):(refs\/remotes\/pull\/\d+\/merge)$/u.exec(line)
    return match?.[2] === ref ? [match[1]] : []
  })
  if (fetched.length !== 1) return
  const switchAt = checkout.findIndex(line => /\[command\](?:\S+\/)?git checkout /u.test(line) && line.endsWith(' ' + ref))
  if (switchAt < 0) return
  const head = checkout.findIndex((line, index) => index > switchAt && /\[command\](?:\S+\/)?git log -1 --format=%H$/u.test(line))
  if (head >= 0 && checkout[head + 1]?.endsWith(' ' + fetched[0])) return fetched[0]
}

function commitHeader(object: string, commit: string) {
  assert.ok(typeof object === 'string' && object.length <= 96 * 1024 && sha.test(commit), '插件 Git 证明对象无效')
  const bytes = Buffer.from(object, 'base64')
  assert.ok(bytes.toString('base64') === object && bytes.length <= 64 * 1024, '插件 Git 证明对象编码无效')
  const actual = createHash('sha1').update(`commit ${bytes.length}\0`).update(bytes).digest('hex')
  assert.equal(commit, actual, '插件 Git 证明对象与提交 ID 不符')
  return bytes.toString('utf8').split('\n', 4)
}

export function verifiedCheckoutTree(proof: CheckoutProof, head: string, signed: string) {
  assert.ok(proof && sha.test(proof.workflow) && integer(proof.run) && integer(proof.attempt) && integer(proof.step),
    '插件归档检出证据无效')
  const [tree, base, candidate, following] = commitHeader(proof.object, proof.commit)
  const [sourceTree] = commitHeader(proof.sourceObject, signed)
  const match = /^tree ([0-9a-f]{40})$/u.exec(tree)
  assert.ok(match && /^parent [0-9a-f]{40}$/u.test(base) && candidate === 'parent ' + head && following?.startsWith('author '),
    '插件归档检出对象须为以 PR HEAD 为第二父提交的合并提交')
  assert.equal(sourceTree, tree, '插件归档实际检出和签发提交的代码树不同')
  return match[1]
}
