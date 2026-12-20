import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { runtimeModule, runtimeRequire } from '../harness-engineering-platform/packages/host/hep-context/contracts/dsh-runtime.ts'
import { allocateCommandScratch } from '../harness-engineering-platform/packages/host/hep-context/contracts/temporary-gc.ts'

const workspace = resolve(import.meta.dirname, '..')
const runtime = process.env.HEP_DSH
const load = name => runtimeModule('@deepseek-ai/' + name, runtime)
const runtimeHome = '/var/lib/dsh/profiles/web/harness-bundle/'
const agentIds = ['security-operations-expert', 'business-agent-research']

function hostServices() {
  return {
    mcpSessionManager: { resolveTool() { return undefined } },
    workingDirectory: { host() { return undefined } },
  }
}

async function mountPresets(t, agentId, isolateProvider = true) {
  const boot = await load('dsh-app-boot')
  const resolveNative = name => pathToFileURL(runtimeRequire(name, runtime).resolve(name)).href
  const { parseEntryYaml } = await load('cordis-plugin-include')
  const modules = await Promise.all([
    'dsh-session-data-persisted', 'dsh-session-store', 'dsh-session-projection',
    'dsh-llm', 'dsh-system-prompt', 'dsh-agent', 'dsh-tools', 'dsh-tool-registry-native',
    'dsh-token-meter', 'dsh-commands', 'dsh-user-questions', 'dsh-agent-preset-registry', 'dsh-subagent',
  ].map(load))
  const scratch = allocateCommandScratch(workspace, workspace)
  const root = mkdtempSync(join(scratch.path, 'preset-'))
  t.after(() => rmSync(scratch.path, { recursive: true, force: true }))
  const bundle = join(workspace, 'manager-workspace/business-agents/agents', agentId, 'dsh-home/profiles/web/harness-bundle')
  const patches = boot.loadOverlayPatches('dsh', join(bundle, 'cordis.patch.yml'))
  const entries = boot.composeEntries([patches], () => {})
    .filter(row => row.name === '@deepseek-ai/dsh-agent-preset')
  for (const [index, entry] of entries.entries()) {
    entry.name = resolveNative(entry.name)
    const { config } = entry
    const include = config.plugins.find(item => item.name === 'cordis:include')
    assert.ok(include, config.id)
    const relative = include.config.path.replace(runtimeHome, '')
    const input = readFileSync(join(bundle, relative), 'utf8').replaceAll(runtimeHome, bundle + '/')
    const path = join(root, `preset-${index}.yml`)
    writeFileSync(path, JSON.stringify(resolvePresetModules(parseEntryYaml(input), resolveNative)))
    include.config.path = path
    if (!isolateProvider && config.id === agentId) delete include.isolate?.assetDiscoveryAdmission
  }
  assert.ok(entries.length > 1, '应装载主 Preset 与其子角色')
  const configPath = join(root, 'cordis.yml')
  writeFileSync(configPath, JSON.stringify(entries))
  const ctx = await boot.boot('dsh', configPath, [], async ctx => {
    for (const [name, service] of Object.entries(hostServices())) ctx.provide(name, service)
    for (const entry of modules) await ctx.plugin(entry.default ?? entry)
  })
  t.after(() => ctx.fiber.dispose())
  return { ctx, entries }
}

function resolvePresetModules(rows, resolveNative) {
  for (const row of rows) {
    if (row.name.startsWith('@deepseek-ai/')) row.name = resolveNative(row.name)
    if (row.group === true) resolvePresetModules(row.config, resolveNative)
  }
  return rows
}

for (const id of agentIds) {
  test(`${id} 的主 Preset 与子角色可由 DSH 原生 Loader 装载`, async t => {
    const { ctx, entries } = await mountPresets(t, id)
    for (const entry of entries) {
      const row = await ctx.agentPresets.resolve(entry.config.id)
      assert.equal(row.broken, undefined, row.broken)
    }
    const compositions = ctx.agentPresets.inspectCompositions()
    assert.equal(compositions.length, entries.length)
    for (const row of compositions) assert.deepEqual(row.leakedServices, [], row.id)
    assert.equal(ctx.get('policyDispatchAdmission'), undefined)
    assert.equal(ctx.get('assetDiscoveryAdmission'), undefined)
  })
}

test('主 Preset 的业务服务泄漏到根级时，DSH 拒绝装载', async t => {
  const id = agentIds[0]
  const { ctx } = await mountPresets(t, id, false)
  assert.match((await ctx.agentPresets.resolve(id)).broken ?? '', /Preset services require isolate realms: assetDiscoveryAdmission/u)
})
