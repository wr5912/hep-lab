import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

/** 测试只物化本次固定的无害 Harness，不改业务清单或当前 Git 分支。 */
export function createEphemeralAgent(repository: string, options: { pin?: boolean } = {}) {
  const root = resolve(repository)
  const git = (args: string[], env = process.env, input?: string) => execFileSync('git', ['-C', root, ...args], { env, input, encoding: 'utf8' }).trim()
  if (git(['rev-parse', '--show-toplevel']) !== root || !lstatSync(join(root, 'agents')).isDirectory()) {
    throw new Error('验收夹具必须位于独立业务仓的实体 agents 目录')
  }
  const id = 'zz-test-' + randomUUID().replaceAll('-', '').slice(0, 16)
  const relative = 'agents/' + id
  const path = join(root, relative)
  const ref = 'refs/hep-test/' + id
  const preset = 'dsh/presets/' + id + '/agent.cordis.yml'
  const patch = 'dsh/managed/' + id + '.patch.yml'
  const files = {
    'harness.yaml': JSON.stringify({
      schema_version: '1.0', agent: { id, name: '临时验证助手', retention: 'ephemeral' },
      loadable_assets: { workspace: 'dsh/workspace', managed_root: 'dsh/managed', preset_root: 'dsh/presets',
        preset_id: id, preset_file: id + '/agent.cordis.yml', profile_patch: patch }, credential_environment_keys: [],
    }),
    'dsh/workspace/AGENTS.md': '# 临时验证助手\n\n解释合成验收数据。保持只读，不使用工具或外部服务。\n',
    [preset]: JSON.stringify([
      { id: 'persona', name: '/opt/dsh/packages/preset/persona/lib/index.js', config: { prefix: '你是临时验证助手。仅回答合成测试问题，不使用工具。' } },
    ]),
    [patch]: JSON.stringify([
      { id: 'agent-preset-registry', config: { default: id } },
      { insert: [{ id: 'hep-ephemeral-preset', name: '@deepseek-ai/dsh-agent-preset', config: { id, plugins: [
        { id: 'identity', name: 'cordis:include', config: { path: '/opt/dsh-presets/' + id + '/agent.cordis.yml' } },
      ] } }] },
    ]),
  }
  let commit: string | undefined
  mkdirSync(path, { mode: 0o755 })
  try {
    for (const [name, bytes] of Object.entries(files)) {
      const target = join(path, name)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, bytes + '\n', { flag: 'wx', mode: 0o644 })
    }
    if (options.pin) {
      const scratch = mkdtempSync(join(tmpdir(), 'hep-ephemeral-index-'))
      try {
        const env = { ...process.env, GIT_INDEX_FILE: join(scratch, 'index'),
          GIT_AUTHOR_NAME: 'HEP Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
          GIT_COMMITTER_NAME: 'HEP Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' }
        git(['read-tree', 'HEAD'], env)
        git(['add', '-f', '--', relative], env)
        const tree = git(['write-tree'], env)
        commit = git(['commit-tree', tree, '-p', 'HEAD'], env, '创建本次验收的临时 Harness\n')
        git(['update-ref', ref, commit, '0000000000000000000000000000000000000000'])
      } finally { rmSync(scratch, { recursive: true, force: true }) }
    }
    return {
      id, path, source: 'business:' + id + (commit ? '@' + commit : ''),
      cleanup() {
        // 先核对全部文件；异常写入保留，调用方记录证据并报告。
        if (!lstatSync(path).isDirectory()) throw new Error(`临时 Harness 目录已变更，保留核对：${path}`)
        const list = (directory: string, prefix = ''): string[] => readdirSync(directory, { withFileTypes: true }).flatMap(entry =>
          entry.isDirectory() ? list(join(directory, entry.name), prefix + entry.name + '/') : [prefix + entry.name])
        const actual = list(path)
        if (actual.length !== Object.keys(files).length || actual.some(name => !Object.hasOwn(files, name)
          || !lstatSync(join(path, name)).isFile() || readFileSync(join(path, name), 'utf8') !== files[name as keyof typeof files] + '\n')) {
          throw new Error(`临时 Harness 中有意外变更，保留核对：${path}`)
        }
        if (commit) git(['update-ref', '-d', ref, commit])
        rmSync(path, { recursive: true })
      },
    }
  } catch (error) {
    rmSync(path, { recursive: true, force: true })
    throw error
  }
}
