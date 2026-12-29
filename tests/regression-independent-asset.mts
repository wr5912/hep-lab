import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync,
  renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'

const sha = /^[a-f0-9]{64}$/
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const json = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + '\n')
const decode = (value: Buffer) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(value)
type EvaluationDocument = { case_ids: string[]; cases: Record<string, unknown>; catalog: Array<{ case_id: string; scene: string }>;
  ranges: Record<string, { start_line: number; end_line: number }> }
type Parse = (source: string) => EvaluationDocument

function privateDirectory(directory: string) {
  const info = lstatSync(directory)
  if (!info.isDirectory() || realpathSync(directory) !== directory || info.uid !== process.geteuid?.() || info.mode & 0o077) {
    throw new Error('独立评测须使用评测者拥有的私有实体目录')
  }
}

function privateFile(path: string, readonly = false) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.uid !== process.geteuid?.() || info.nlink !== 1 || info.mode & (readonly ? 0o277 : 0o077)) {
      throw new Error('独立留出须为评测者拥有的私有文件')
    }
    return readFileSync(fd)
  } finally { closeSync(fd) }
}

function blocks(document: string, catalog: EvaluationDocument, ids: readonly string[]) {
  const offsets = [0, ...Array.from(document.matchAll(/\n/g), match => match.index! + 1)]
  return catalog.catalog.filter(row => ids.includes(row.case_id)).map(row => {
    const bounds = catalog.ranges[row.case_id]
    const body = document.slice(offsets[bounds.start_line], offsets[bounds.end_line] ?? document.length).trimEnd()
    return `## ${row.scene}\n\n${body}`
  })
}

function pairedDocument(parse: Parse, development: string, requested: string[], holdout: string) {
  const source = parse(development), reserved = parse(holdout)
  const selected = source.case_ids.filter(id => requested.includes(id))
  if (selected.length !== new Set(requested).size || selected.some(id => reserved.case_ids.includes(id))) {
    throw new Error('开发集缺少选定用例或与留出集重叠')
  }
  const combined = '# 独立回归评测\n\n' + [...blocks(development, source, selected), ...blocks(holdout, reserved, reserved.case_ids)].join('\n\n') + '\n'
  const catalog = parse(combined), cases = { ...Object.fromEntries(selected.map(id => [id, source.cases[id]])), ...reserved.cases }
  if (!isDeepStrictEqual(catalog.case_ids, [...selected, ...reserved.case_ids]) || !isDeepStrictEqual(catalog.cases, cases)) {
    throw new Error('配对文档改变了已冻结的用例内容')
  }
  return Buffer.from(combined)
}

function writeAsset(directory: string, asset: string, manifest: Buffer, content: Buffer) {
  const target = join(directory, asset)
  if (lstatSync(target, { throwIfNoEntry: false })) {
    privateDirectory(target)
    if (!privateFile(join(target, 'manifest.json')).equals(manifest) || !privateFile(join(target, 'evaluation.md')).equals(content)) {
      throw new Error('同摘要的已登记资产字节不匹配')
    }
    return
  }
  const temporary = mkdtempSync(join(directory, '.staging-'))
  try {
    writeFileSync(join(temporary, 'manifest.json'), manifest, { flag: 'wx', mode: 0o400 })
    writeFileSync(join(temporary, 'evaluation.md'), content, { flag: 'wx', mode: 0o400 })
    renameSync(temporary, target)
    chmodSync(target, 0o500)
  } finally { rmSync(temporary, { force: true, recursive: true }) }
}

export function stageIndependentAsset(values: Record<string, unknown>, parse: Parse) {
  const field = (name: string) => {
    const value = values[name]
    if (typeof value !== 'string' || !value) throw new Error(`缺少 --${name}`)
    return value
  }
  const data = field('data'), holdout = field('holdout'), descriptor = join(data, 'workspace.json'), source = field('source')
  privateDirectory(data)
  privateDirectory(holdout)
  const lock = openSync(join(data, '.independent-evaluation.lock'), constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
  try {
    const lockInfo = fstatSync(lock)
    if (!lockInfo.isFile() || lockInfo.uid !== process.geteuid?.() || lockInfo.nlink !== 1 || lockInfo.mode & 0o077) throw new Error('独立评测锁必须是私有普通文件')
    const locked = spawnSync('flock', ['--exclusive', '--timeout', '20', '3'], { stdio: ['ignore', 'ignore', 'ignore', lock], timeout: 21_000 })
    if (locked.error || locked.status !== 0) throw new Error('无法获取独立评测授权登记锁')
    const workspace = JSON.parse(decode(privateFile(descriptor))), approvals = workspace.privateEvaluation?.authorized_manifests
    const origin = field('origin')
    if (!/^workspace-[a-zA-Z0-9-]+$/.test(workspace.id ?? '') || workspace.id === origin || workspace.privateEvaluation?.origin_workspace_id !== origin
      || !approvals || typeof approvals !== 'object' || Array.isArray(approvals)) throw new Error('独立工作区与交接来源的登记不一致')
    if (!/^business:security-operations-expert(?:-mock)?@[a-f0-9]{40}$/.test(source)) throw new Error('当前留出仅适用已冻结的安全运营业务来源')
    const manifestSha = field('holdout-manifest-sha256'), evaluationSha = field('holdout-sha256'), handoffSha = field('handoff-sha256')
    if (![manifestSha, evaluationSha, handoffSha].every(value => sha.test(value))) throw new Error('交接和独立留出需要有效的 SHA-256 摘要')
    const rawManifest = privateFile(join(holdout, 'manifest.json'), true), reserved = privateFile(join(holdout, 'evaluation.md'), true)
    const declared = JSON.parse(decode(rawManifest)), ids = parse(decode(reserved)).case_ids, expected = values['holdout-case'] as string[] | undefined
    if (digest(rawManifest) !== manifestSha || digest(reserved) !== evaluationSha || declared?.evaluation_file !== 'evaluation.md'
      || declared?.evaluation_sha256 !== evaluationSha || !isDeepStrictEqual(ids, declared?.case_ids)
      || expected && !isDeepStrictEqual(ids.toSorted(), expected.toSorted())) throw new Error('独立留出清单、正文或编号与冻结交接不同')
    let content = reserved
    const developmentSha = values['development-sha256'] ?? null
    if (typeof values.development === 'string') {
      const document = readFileSync(values.development), selected = values['development-case'] as string[] | undefined
      if (digest(document) !== developmentSha || !selected?.length) throw new Error('开发用例的冻结文档摘要或选定集合不一致')
      content = pairedDocument(parse, decode(document), selected, decode(reserved))
    }
    const caseIds = parse(decode(content)).case_ids
    const authorization = digest(JSON.stringify([handoffSha, manifestSha, source, developmentSha, caseIds]))
    const receipt = { workspace_id: workspace.id, origin_workspace_id: origin, authorization_sha256: authorization,
      evaluation_sha256: digest(content), case_ids: caseIds }
    const manifest = json({ schema_version: 1, workspace_id: workspace.id, origin_workspace_id: origin,
      authorization_sha256: authorization, source_ids: [source], evaluation_sha256: receipt.evaluation_sha256, case_ids: caseIds })
    const asset = digest(manifest), local = join(data, '.hep/state'), directory = join(local, 'independent-evaluation')
    mkdirSync(local, { recursive: true, mode: 0o700 })
    if (!lstatSync(local).isDirectory() || realpathSync(local) !== local) throw new Error('独立评测运行目录不应指向其他工作区')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    privateDirectory(directory)
    writeAsset(directory, asset, manifest, content)
    if (approvals[asset] !== authorization) {
      const temporary = mkdtempSync(join(data, '.workspace-'))
      try {
        approvals[asset] = authorization
        const file = join(temporary, 'workspace.json')
        writeFileSync(file, json(workspace), { flag: 'wx', mode: 0o600 })
        renameSync(file, descriptor)
      } finally { rmSync(temporary, { force: true, recursive: true }) }
    }
    return { ...receipt, manifest_sha256: asset }
  } finally { closeSync(lock) }
}

if (import.meta.main) {
  try {
    const fields = ['data', 'program', 'holdout', 'origin', 'source', 'holdout-sha256', 'holdout-manifest-sha256', 'handoff-sha256', 'development', 'development-sha256']
    const { values } = parseArgs({ options: { ...Object.fromEntries(fields.map(key => [key, { type: 'string' as const }])),
      'holdout-case': { type: 'string', multiple: true }, 'development-case': { type: 'string', multiple: true } } })
    const program: unknown = values.program
    if (typeof program !== 'string' || realpathSync(program) !== program) throw new Error('缺少已冻结的程序根')
    const require = createRequire(join(program, 'package.json'))
    const module = require(join(program, 'packages/host/hep-evaluation/lib/contract.js')) as { parseEvaluationDocument: Parse }
    console.log(JSON.stringify(stageIndependentAsset(values, module.parseEvaluationDocument)))
  } catch (error) { console.error(`独立评测资产未就绪：${(error as Error).message}`); process.exitCode = 1 }
}
