import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { globSync, lstatSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, posix, resolve } from 'node:path'
import { repositoryPathsFor, verifyWorkspacePluginSources } from './hep-lab-space.mts'
import { pluginOriginalsPath } from './plugin-intake.mts'
import { bindPluginConsumers, verifyPluginPublications, type VerifiedPublication } from './plugin-publication.mts'
import { digest, hex } from './plugin-release-contract.mts'
import { pluginGit } from './plugin-tag.mts'
import { readFixedFile } from './plugin-publication-files.mts'
import { testScratch } from './storage.mts'
import { readWorkspaceLock } from './workspace-lock.mts'
import { readBusinessArtifactLocks } from '../harness-engineering-platform/packages/tooling/hep-deploy/agent/artifact-locks.mts'
import { assertCandidateFile, harnessRelativePath } from '../harness-engineering-platform/packages/host/hep-assets/contracts/candidate-path.ts'
import { atomicWrite } from '../harness-engineering-platform/packages/host/hep-assets/contracts/asset-files.ts'
import { businessPluginDirectory } from '../harness-engineering-platform/packages/host/hep-assets/contracts/harness-runtime-config.ts'

type DirectoryCopy = { package: string; directory: string }
type GeneratedCopy = { package: string; member: string; output: string; generator: { path: string; sha256: string } }
type Rules = Record<string, Record<string, DirectoryCopy | GeneratedCopy | null>>
type Reader = (path: string) => Buffer | undefined
export type BusinessPluginSource = { agents: string[]; read: Reader }
type Archive = VerifiedPublication['archives'][number]
const agentPath = /^agents\/([a-z0-9]+(?:-[a-z0-9]+)*)\/harness\.yaml$/u

export function businessPluginGitSource(repository: string, commit: string): BusinessPluginSource {
  assert.match(commit, /^[a-f0-9]{40}$/u)
  const tree = pluginGit(repository, ['--no-replace-objects', 'ls-tree', '-r', '-z', commit, '--', 'agents', 'tools']).toString().split('\0')
  const blobs = new Map(tree.filter(Boolean).map(row => {
    const split = row.indexOf('\t')
    const [mode, type, object] = row.slice(0, split).split(' ')
    return [row.slice(split + 1), { mode, type, object }]
  }))
  return {
    agents: [...blobs.keys()].flatMap(path => agentPath.exec(path)?.[1] ?? []).sort(),
    read(path) {
      const file = blobs.get(path)
      if (!file) return
      assert.ok(file.type === 'blob' && ['100644', '100755'].includes(file.mode), `业务插件来源须为普通文件：${path}`)
      return pluginGit(repository, ['--no-replace-objects', 'cat-file', 'blob', file.object])
    },
  }
}

export function businessPluginWorktreeSource(repository: string, snapshot: BusinessPluginSource): BusinessPluginSource {
  const agents = globSync('agents/*/harness.yaml', { cwd: repository }).flatMap(path => agentPath.exec(path)?.[1] ?? [])
  return { agents: [...new Set([...snapshot.agents, ...agents])].sort(), read(path) {
    if (!lstatSync(resolve(repository, harnessRelativePath(path)), { throwIfNoEntry: false })) return
    return readFileSync(assertCandidateFile(repository, path))
  } }
}

const commandEnvironment = { PATH: process.env.PATH, LC_ALL: 'C.UTF-8' }

function tar(args: string[], bytes: Buffer) {
  return execFileSync('tar', args, { input: bytes, env: commandEnvironment,
    timeout: 30_000, maxBuffer: 32 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] })
}

function openArchive(archive: Archive) {
  const bytes = readFixedFile(archive.path)
  assert.equal(digest(bytes), archive.sha256, `已核验插件归档发生变化：${archive.name}`)
  const members = new Set<string>()
  for (const line of tar(['-tvzf', '-', '--full-time', '--quoting-style=literal'], bytes).toString().trimEnd().split('\n')) {
    if (/^d\S+\s+\S+\s+\d+\s+\S+\s+\S+\s+package\/(?:[A-Za-z0-9_.-]+\/)*$/u.test(line)) continue
    const match = /^-\S+\s+\S+\s+\d+\s+\S+\s+\S+\s+(package\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)$/u.exec(line)
    assert.ok(match, `签名插件归档含无效条目：${archive.name} ${line}`)
    const name = harnessRelativePath(match[1].slice('package/'.length))
    assert.ok(!members.has(name), `签名插件归档含重复文件：${archive.name}/${name}`)
    members.add(name)
  }
  return { bytes, members, read: (name: string) => {
    assert.ok(members.has(name), `签名插件归档缺少文件：${archive.name}/${name}`)
    return tar(['-xOzf', '-', '--', 'package/' + name], bytes)
  } }
}

function generateCopy(root: string, source: BusinessPluginSource, rule: GeneratedCopy, archive: Buffer, member: Buffer) {
  const generator = rule.generator
  assert.ok(generator && typeof generator.path === 'string' && generator.path.startsWith('tools/')
    && generator.path.endsWith('.mjs') && hex.test(generator.sha256), '业务插件生成入口须登记路径及受信摘要')
  const script = source.read(harnessRelativePath(generator.path))
  assert.ok(script?.length && digest(script) === generator.sha256, `业务插件生成入口与受信摘要不同：${generator.path}`)
  assert.ok(member.length, `业务插件签名归档成员为空：${rule.member}`)
  const scratch = testScratch(root)
  try {
    const entry = join(scratch, 'generate.mjs'), input = join(scratch, 'signed.tgz')
    writeFileSync(entry, script, { mode: 0o400, flag: 'wx' })
    writeFileSync(input, archive, { mode: 0o400, flag: 'wx' })
    const output = execFileSync(process.execPath, [entry, input], {
      cwd: scratch, env: commandEnvironment, timeout: 30_000, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    })
    const position = output.indexOf(member)
    assert.ok(position >= 0 && output.indexOf(member, position + 1) < 0,
      `业务插件生成结果须原样包含一份签名归档成员：${rule.member}`)
    return output
  } finally { rmSync(scratch, { recursive: true, force: true }) }
}

function publicCopies(directory: string, members: ReadonlySet<string>) {
  if (directory !== '.') harnessRelativePath(directory)
  const metadata = new Set(['package.json', 'LICENSE', 'README.md'])
  return new Map([...members].filter(path => posix.dirname(path) === directory && !metadata.has(path))
    .map(path => [posix.basename(path), path]))
}

export function businessPluginCopyRules({ businessCopies }: Pick<VerifiedPublication, 'businessCopies'>): Rules {
  assert.ok(businessCopies && typeof businessCopies === 'object' && !Array.isArray(businessCopies)
    && Object.keys(businessCopies).length, '缺少受信的业务插件制品来源规则')
  return businessCopies as Rules
}

type ArtifactLocks = ReturnType<typeof readBusinessArtifactLocks>

function businessCopyGroups(source: BusinessPluginSource, agent: string, rules: Rules[string]) {
  const base = `agents/${agent}`
  const read: Reader = path => source.read(`${base}/${path}`)
  const plugins = businessPluginDirectory(base, read)
  const groups = new Map<string, ArtifactLocks>()
  for (const item of readBusinessArtifactLocks(base, undefined, read)) {
    const group = item.checksums.slice(plugins.length + 1)
    if (!groups.has(group)) groups.set(group, [])
    groups.get(group)!.push(item)
  }
  const missing = Object.entries(rules).filter(([group, rule]) => rule && !groups.has(group)).map(([group]) => group)
  const unknown = [...groups.keys()].filter(group => !Object.hasOwn(rules, group))
  assert.ok(!missing.length && !unknown.length, `业务插件消费组与受信来源规则不同：${agent} 缺少 ${missing.join('、') || '无'}，未登记 ${unknown.join('、') || '无'}`)
  return { agent, base, read, groups }
}

function checkCopyGroup(root: string, source: BusinessPluginSource, context: ReturnType<typeof businessCopyGroups>, group: string, rule: DirectoryCopy | GeneratedCopy,
  archive: Archive, reader: ReturnType<typeof openArchive>, derive: boolean) {
  const { agent, base, read, groups } = context
  const items = groups.get(group)!
  const members = 'directory' in rule ? publicCopies(rule.directory, reader.members) : new Map([[rule.output, rule.member]])
  const names = items.map(item => posix.basename(item.path)).sort()
  assert.deepEqual(names, [...members.keys()].sort(), `业务插件文件集合与签名归档不同：${agent}/${group}`)
  return items.map(item => {
    const member = members.get(posix.basename(item.path))!
    const raw = reader.read(member)
    const bytes = 'directory' in rule ? raw : generateCopy(root, source, rule, reader.bytes, raw)
    const sha256 = digest(bytes)
    if (!derive) {
      assert.equal(item.sha256, sha256, `业务插件声明摘要与签名归档不同：${agent}/${item.path}（${archive.name}@${archive.version}）`)
      const inline = read(item.path)
      if (inline) assert.equal(digest(inline), sha256, `业务插件实际文件与签名归档不同：${agent}/${item.path}`)
    }
    return { agent, path: `${base}/${item.path}`, checksums: `${base}/${item.checksums}`, sha256,
      bytes: bytes.length, package: archive.name, version: archive.version, member, ...(derive && { content: bytes }) }
  })
}

export function verifyBusinessPluginConsumption(root: string, source: BusinessPluginSource, publication: VerifiedPublication,
  { deriveAgent }: { deriveAgent?: string } = {}) {
  const rules = businessPluginCopyRules(publication)
  for (const id of Object.keys(rules)) assert.ok(source.agents.includes(id), `缺少登记的插件消费方：${id}`)
  const archives = new Map(publication.archives.filter(item => item.domain === 'business').map(item => [item.name, item]))
  const readers = new Map<string, ReturnType<typeof openArchive>>()
  const agents = deriveAgent ? source.agents.filter(agent => agent === deriveAgent) : source.agents
  const results = agents.flatMap(agent => {
    const policy = rules[agent] ?? {}
    const context = businessCopyGroups(source, agent, policy)
    return Object.entries(policy).flatMap(([group, rule]) => {
      if (!rule) return []
      const archive = archives.get(rule.package)
      assert.ok(archive, `业务仓消费了尚未签发的插件：${rule.package}`)
      if (!readers.has(rule.package)) readers.set(rule.package, openArchive(archive))
      return checkCopyGroup(root, source, context, group, rule, archive, readers.get(rule.package)!, Boolean(deriveAgent))
    })
  })
  if (deriveAgent) assert.ok(results.length, `找不到有签名制品的业务智能体：${deriveAgent}`)
  return results
}

export async function verifyWorkspacePluginConsumption(root: string,
  { input, source, deriveAgent, lock = readWorkspaceLock(root), sources }: { input?: string; source?: BusinessPluginSource; deriveAgent?: string;
    lock?: ReturnType<typeof readWorkspaceLock>; sources?: Awaited<ReturnType<typeof verifyWorkspacePluginSources>> } = {}) {
  const paths = repositoryPathsFor(root)
  const scanned = sources ?? await verifyWorkspacePluginSources(root, lock)
  assert.ok(scanned?.publishedCommits && lock.pluginSources.tags, '业务插件消费需要两仓签名标签及冻结源码')
  const publication = await verifyPluginPublications(root, input ?? pluginOriginalsPath(root, lock.pluginSources.tags),
    lock.pluginSources, scanned.packages, scanned.publishedCommits)
  bindPluginConsumers(publication, lock.pluginSources, scanned.packages)
  const repository = resolve(root, paths.business_agents)
  const actual = source ?? businessPluginGitSource(repository, lock.repositories.business_agents.commit)
  return { publication, files: verifyBusinessPluginConsumption(root, actual, publication, { deriveAgent }) }
}

export async function verifyPluginBuildInputs(root: string, business: string, input?: string) {
  const paths = repositoryPathsFor(root)
  if (!paths.platform_plugins) return
  assert.equal(business, resolve(root, paths.business_agents), '正式业务构建须使用登记的业务工作树')
  const lock = readWorkspaceLock(root)
  const commit = lock.repositories.business_agents.commit
  const source = businessPluginWorktreeSource(business, businessPluginGitSource(business, commit))
  await verifyWorkspacePluginConsumption(root, { input, source, lock })
  const { verifyFrozenWorkspaceBusinessBuilds } = await import('../harness-engineering-platform/packages/tooling/hep-deploy/business-build.mts')
  await verifyFrozenWorkspaceBusinessBuilds(resolve(root, paths.data), business, commit)
}

export async function syncBusinessPluginConsumption(root: string, agent: string) {
  const lock = readWorkspaceLock(root)
  const repository = resolve(root, repositoryPathsFor(root).business_agents)
  const source = businessPluginWorktreeSource(repository, businessPluginGitSource(repository, lock.repositories.business_agents.commit))
  const { files } = await verifyWorkspacePluginConsumption(root, { source, deriveAgent: agent, lock })
  const sums = new Map<string, string[]>()
  for (const entry of files) {
    assert.ok(entry.content, '缺少正式业务插件制品')
    const target = resolve(repository, entry.path)
    const current = source.read(entry.path)
    if (!current?.equals(entry.content)) atomicWrite(repository, target, entry.content, undefined, current ?? null)
    const checksums = sums.get(entry.checksums) ?? []
    checksums.push(`${entry.sha256}  ${posix.basename(entry.path)}`)
    sums.set(entry.checksums, checksums)
  }
  for (const [file, lines] of sums) {
    const previous = source.read(file)
    const bytes = Buffer.from(lines.join('\n') + '\n')
    if (!previous?.equals(bytes)) atomicWrite(repository, resolve(repository, file), bytes, undefined, previous ?? null)
  }
  return { agent, files: files.length, checksumFiles: sums.size }
}

if (import.meta.main) {
  const [root, agent] = process.argv.slice(2)
  try {
    assert.ok(root && agent, '使用 hep-lab plugin sync-business <智能体 ID>')
    console.log(JSON.stringify(await syncBusinessPluginConsumption(root, agent), null, 2))
  } catch (error) {
    console.error((error as Error).message)
    process.exitCode = 1
  }
}
