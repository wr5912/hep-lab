import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { assistantActionContract, assistantActions } from '../harness-engineering-platform/packages/host/hep-assistant-tools/src/tool-contracts.ts'
import { temporaryDirectory } from './repository-git-fixture.mjs'

const workspace = fileURLToPath(new URL('..', import.meta.url))
const program = join(workspace, 'harness-engineering-platform')
const manager = join(workspace, 'platform-manager-dsh-home')
const businessSource = join(workspace, 'manager-workspace/business-agents')
const methods = () => new Map(assistantActions.agents.map(action => [action, assistantActionContract('agents', action)]))

test('管理方法示例使用当前公开动作及业务来源字段', () => {
  const contracts = methods(), checked = new Set(), unavailable = []
  const markdown = directory => readdirSync(directory, { recursive: true }).filter(path => path.endsWith('.md')
    && !path.split('/').some(part => part === '.upstream' || part === 'runs')).map(path => join(directory, path))
  const paths = [join(manager, 'AGENTS.md'), join(manager, 'README.md'), ...markdown(join(manager, 'skills')),
    ...markdown(join(manager, 'docs/harness-research'))]
  const actionPattern = /`((?:business|edit|cases|assets|eval|runs|datasets|research|documents|tasks|migrations|fusion|features|compute-variants|versions|decision|feedback)\/[a-z][a-z/-]*)(?=[\s`{])/gu
  for (const path of paths) for (const [, action] of readFileSync(path, 'utf8').matchAll(actionPattern)) {
    checked.add(action)
    if (!contracts.has(action)) unavailable.push(path + ' ' + action)
  }
  assert.deepEqual(unavailable, [])
  for (const action of ['business/detail', 'edit/read', 'edit/preview', 'edit/apply', 'eval/preview', 'runs/compare',
    'compute-variants/list', 'compute-variants/resolve', 'compute-variants/status', 'compute-variants/finalize',
    'feedback/candidate-preview', 'feedback/selected-trace', 'feedback/draft-save']) assert.ok(checked.has(action), action)
  for (const [action, fields] of [['compute-variants/resolve', ['source_id']], ['compute-variants/status', ['request_id']],
    ['compute-variants/finalize', ['request_id', 'expected_candidate_sha256']], ['business/detail', ['source']], ['business/read', ['source']]]) {
    const { properties } = contracts.get(action).input_schema
    for (const field of fields) assert.equal(properties[field].type, 'string')
    if (action.startsWith('business/')) assert.ok(properties.agent_id)
  }
})

test('业务仓校验与公开编辑使用同一份原生来源，固定 Git 版本保持只读', t => {
  const root = temporaryDirectory(t, 'hep-native-method-'), data = join(root, 'data'), business = join(root, 'business')
  const agent = 'agents/method-fixture', home = agent + '/dsh-home', profile = home + '/profiles/web', bundle = profile + '/harness-bundle'
  const write = (directory, path, value) => {
    const target = join(directory, path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value))
  }
  write(business, agent + '/harness.yaml', { schema_version: '3.0', agent: { id: 'method-fixture' },
    loadable_assets: { home: 'dsh-home', profile: 'web', preset_id: 'method-fixture' }, credential_environment_keys: [] })
  write(business, home + '/AGENTS.md', '# 固定业务角色\n')
  write(business, bundle + '/presets/method-fixture/agent.cordis.yml', '[]\n')
  write(business, profile + '/cordis.patch.yml', '[]\n')
  write(business, bundle + '/cordis.patch.yml', "- name: '@deepseek-ai/dsh-agent-preset'\n  config: {id: method-fixture}\n")
  write(business, profile + '/package.json', { name: 'method-fixture-profile', dependencies: { 'method-fixture-harness': 'link:./harness-bundle' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'method-fixture-harness'] } } })
  write(business, bundle + '/package.json', { name: 'method-fixture-harness', dsh: { bundle: { patch: './cordis.patch.yml' } } })
  write(business, agent + '/evaluation.md', '# 业务用例\n\n#### U-READ-001 固定资料查询\n\n**用户输入**\n\n> 读取固定示例\n\n**预期**\n\n依据实际资料回答。\n')
  write(business, 'manifest.yaml', { schema_version: 1,
    agents: [{ agent_id: 'method-fixture', path: agent, status: 'active', evaluation_path: agent + '/evaluation.md' }] })
  const release = { schema_version: 2, kind: 'BusinessAgentReleaseManifest', source_contract: 'business:<agent-id>@<commit>' }
  write(business, 'release-manifest.yaml', release)
  mkdirSync(join(business, 'contract'))
  for (const version of [1, 3]) {
    const path = `contract/asset-contract.v${version}.schema.json`
    copyFileSync(join(businessSource, path), join(business, path))
  }
  const validate = () => spawnSync(process.env.HEP_PYTHON || 'python3',
    [join(businessSource, 'tools/check_agents.py'), '--root', business], { encoding: 'utf8', timeout: 30000 })
  const current = validate()
  assert.equal(current.status, 0, current.stderr || current.stdout)
  assert.equal(JSON.parse(current.stdout).valid, true)
  write(business, 'release-manifest.yaml', { ...release, active_agent_ids: [] })
  assert.equal(JSON.parse(validate().stdout).valid, false)
  write(business, 'release-manifest.yaml', release)
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-C', business, ...args])
  git('init', '-b', 'main')
  git('config', 'user.name', 'Method fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  git('add', '.')
  git('commit', '-m', '固定原生业务来源')
  git('tag', 'method/v1')
  write(data, 'workspace.json', { schemaVersion: 1, id: 'workspace-method-fixture' })
  write(data, 'config/repositories.json', { schemaVersion: 1, repositories: [{ id: 'business-agents', path: business }] })
  const hostHome = join(root, 'host-home'), managerHome = join(root, 'manager-home')
  mkdirSync(hostHome)
  mkdirSync(managerHome)
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(HARNESS_|HEP_|DSH_|XDG_)/u.test(key) && !/(_API_KEY|_TOKEN)$/u.test(key)))
  Object.assign(env, { HOME: hostHome, HARNESS_PROGRAM_ROOT: program, HARNESS_ASSET_ROOT: data,
    HARNESS_BUSINESS_AGENTS_ROOT: business, HARNESS_MANAGER_DSH_HOME: managerHome, HEP_NODE: process.execPath, HEP_PROGRAM_ROOT: program, HEP_ASSET_ROOT: data })
  const script = `
    import assert from 'node:assert/strict'
    import { readFileSync } from 'node:fs'
    const { createAssetOperations, createBusinessAssetRequest } = await import(process.argv[1])
    const data = process.argv[2], signal = new AbortController().signal
    const handler = createBusinessAssetRequest(data, {
      assets: () => createAssetOperations(() => data, signal),
      listVariants: () => ({ variants: [] }),
      loadEvaluation: async () => ({ cases: [] }),
    })
    const call = async (action, input) => {
      const result = await handler(action, input, signal)
      assert.equal(result.ok, true, JSON.stringify(result))
      return result.value
    }
    const source = 'business:method-fixture', path = 'dsh-home/AGENTS.md'
    const detail = await call('business/detail', { source })
    assert.equal(detail.id, 'method-fixture')
    const before = await call('edit/read', { source_id: source, path })
    const input = { source_id: source, edits: [{ path, content: '# 更新后的固定业务角色\\n', expected_sha256: before.sha256 }] }
    await call('edit/preview', input)
    assert.equal(readFileSync(detail.path + '/' + path, 'utf8'), before.content)
    await call('edit/apply', input)
    assert.equal((await call('edit/read', { source_id: source, path })).content, input.edits[0].content)
    const fixed = source + '@method%2Fv1'
    assert.equal((await call('business/read', { source: fixed, path })).content, before.content)
    assert.equal((await handler('edit/apply', { ...input, source_id: fixed }, signal)).error.code, 'read_only')
  `
  execFileSync(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e', script,
    pathToFileURL(join(program, 'packages/host/hep-assets/src/assets.ts')).href, data], { env, timeout: 30000 })
})
