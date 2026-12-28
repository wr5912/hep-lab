import assert from 'node:assert/strict'
import test from 'node:test'
import { branch, historicalReleaseBranch } from '../tools/plugin-release-contract.mts'
import { pluginTagBranch } from '../tools/plugin-tag.mts'
import { readFileSync } from 'node:fs'

test('新签发只接收 main，固定原件仍可回读其原合入分支', () => {
  const lock = JSON.parse(readFileSync(new URL('../.hep/workspace.lock.yaml', import.meta.url), 'utf8'))
  assert.equal(branch, 'main')
  for (const domain of ['platform', 'business']) {
    const prior = lock.pluginSources.tags[domain]
    if (prior.tag === 'plugins-v1.0.0') assert.equal(pluginTagBranch(domain, prior), historicalReleaseBranch)
    assert.equal(pluginTagBranch(domain, { ...prior, objectId: 'a'.repeat(40) }), 'main')
  }
})
