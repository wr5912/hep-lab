import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { repositoryPathsFor } from './hep-lab-space.mts'
import { domains, repositories, type Domain } from './plugin-release-contract.mts'
import { pluginGit, pluginSigningKeys, readPluginSigningTrust, readVerifiedPluginTag, verifyMainPluginSigningSource, type TagSource } from './plugin-tag.mts'
import { originIdentity } from './workspace-lock.mts'

export function pushVerifiedTag(checkout: string, url: string, source: TagSource) {
  const destination = `hep-plugin-tag-${randomUUID()}:`
  const routing = ['-c', `url.${url}.insteadOf=${destination}`, '-c', `url.${url}.pushInsteadOf=${destination}`]
  const configured = pluginGit(checkout, [...routing, 'ls-remote', '--get-url', destination]).toString().trim()
  assert.ok(configured === url, '签名标签的推送与回读地址须与已核验的仓库地址一致')
  const ref = `refs/tags/${source.tag}`
  const refspec = `${source.objectId}^{tag}:${ref}`
  pluginGit(checkout, [...routing, 'push', '--no-follow-tags', '--recurse-submodules=no', '--', destination, refspec],
    undefined, { preserveHooks: true })
  const remote = pluginGit(checkout, [...routing, 'ls-remote', '--refs', destination, ref]).toString().trim()
  assert.equal(remote, `${source.objectId}\t${ref}`, '推送后的签名标签对象与已验证版本不一致')
}

async function publish(root: string, domain: Domain, tag: string) {
  const paths = repositoryPathsFor(root)
  const relative = domain === 'platform' ? paths.platform_plugins : paths.business_plugins
  assert.ok(relative, '签发需要七仓研发工作区')
  const checkout = join(root, relative)
  const url = pluginGit(checkout, ['remote', 'get-url', '--push', '--all', 'origin']).toString().trim()
  const target = `https://github.com/${repositories[domain].name}`
  assert.ok(!url.startsWith('http://') && originIdentity(url) === target, `签发目标必须是登记的插件仓 ${repositories[domain].name}`)
  const committedTrust = pluginGit(root, ['--no-replace-objects', 'show', 'HEAD:.hep/sources.json'])
  const trust = readPluginSigningTrust(root)
  assert.ok(trust.equals(committedTrust), '签发须使用控制仓已提交的信任登记')
  const { source } = readVerifiedPluginTag(domain, tag, checkout, pluginSigningKeys(trust, domain))
  const { merge } = await verifyMainPluginSigningSource(root, domain, source.commit)
  pushVerifiedTag(checkout, url, source)
  return { ...source, pull: merge.pull, check: merge.check }
}

if (import.meta.main) {
  try {
    const [root, domain, tag, ...extra] = process.argv.slice(2)
    assert.ok(root && domains.includes(domain as Domain) && tag && !extra.length,
      '使用 hep-lab plugin publish-tag <platform|business> <已签名标签>')
    console.log(JSON.stringify(await publish(root, domain as Domain, tag), null, 2))
  } catch (error) {
    console.error((error as Error).message)
    process.exitCode = 1
  }
}
