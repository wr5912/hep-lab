import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, unlinkSync } from 'node:fs'
import { basename, join, relative } from 'node:path'
import { assertTemporaryFile } from '../harness-engineering-platform/packages/host/hep-context/contracts/directory-layout.ts'
import { dshCliPath } from '../harness-engineering-platform/packages/runtime/hep-business-runtime/adapter/instance-compose.mts'
import { inspectTemporaryRegistration } from '../harness-engineering-platform/packages/tooling/hep-deploy/layout/temporary-gc.mts'
import { verifyJourneyMounts } from './journey-layout.mts'

export type WebScope = {
  root: string
  layout: 'workspace' | 'standalone'
  home: string
  projectWorkspace: string
  containerId: string
  mounts: Parameters<typeof verifyJourneyMounts>[0]
  workspaceWritable: boolean
}

const webProcessProbe = String.raw`
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const input = JSON.parse(process.argv[1])
const executable = fs.realpathSync(process.execPath)
const matches = fs.readdirSync('/proc').filter(pid => {
  if (!/^[1-9][0-9]*$/.test(pid)) return false
  try {
    const processRoot = '/proc/' + pid
    if (fs.readlinkSync(processRoot + '/exe') !== executable) return false
    const args = fs.readFileSync(processRoot + '/cmdline', 'utf8').split('\0')
    const profile = args.indexOf('--profile')
    const cli = args.indexOf(input.cli)
    return cli > 0 && profile > cli && args[profile + 1] === 'web'
  } catch (error) {
    if (['ENOENT', 'ESRCH', 'EACCES'].includes(error.code)) return false
    throw error
  }
})
if (matches.length !== 1) throw Error('无法确认容器内唯一的原生 DSH Web 进程')
const processRoot = '/proc/' + matches[0]
const environment = new Map()
const keys = new Set(['HOME', 'DSH_HOME', 'DSH_WORKSPACE_PATH', 'DSH_PERMISSION_MODE', 'TMPDIR', 'TMP', 'TEMP', 'XDG_CACHE_HOME'])
for (const row of fs.readFileSync(processRoot + '/environ', 'utf8').split('\0')) {
  const split = row.indexOf('=')
  const name = row.slice(0, split)
  if (!keys.has(name)) continue
  if (environment.has(name)) throw Error('原生进程的目录环境重复')
  environment.set(name, row.slice(split + 1))
}
const cwd = fs.readlinkSync(processRoot + '/cwd')
const namespaceMounts = fs.readFileSync(processRoot + '/mountinfo', 'utf8').trimEnd().split('\n')
  .map(line => line.split(' '))
  .map(fields => ({ destination: fields[4].replace(/\\([0-7]{3})/g, (_, value) => String.fromCharCode(parseInt(value, 8))),
    writable: fields[5].split(',').includes('rw') }))
  .filter(({ destination }) => destination === '/var/lib/dsh' || destination === '/work/project'
    || destination.startsWith('/work/project/') || destination === '/tmp' || destination.startsWith('/tmp/'))
  .sort((a, b) => a.destination.localeCompare(b.destination))
if (JSON.stringify(namespaceMounts) !== JSON.stringify(input.mounts)) throw Error('原生进程的实际挂载与 Web 目录合同不符')
const temporary = ['TMPDIR', 'TMP', 'TEMP'].map(name => environment.get(name))
if (cwd !== '/work/project' || temporary.some(dir => dir !== input.temporary) || os.tmpdir() !== input.temporary
    || fs.realpathSync(input.temporary) !== input.temporary || environment.get('XDG_CACHE_HOME') !== input.temporary + '/xdg-cache'
    || environment.get('HOME') !== '/var/lib/dsh' || environment.get('DSH_HOME') !== '/var/lib/dsh'
    || environment.get('DSH_WORKSPACE_PATH') !== cwd || environment.get('DSH_PERMISSION_MODE') !== input.permissionMode) {
  throw Error('原生进程的 HOME、工作区或暂存环境与挂载不符')
}
let workspaceWrite = 'writable'
if (input.permissionMode === 'read-only') {
  const forbidden = path.join(cwd, input.marker)
  try {
    fs.writeFileSync(forbidden, '', { flag: 'wx', mode: 0o600 })
    fs.unlinkSync(forbidden)
    throw Error('只读工作区意外允许写入')
  } catch (error) {
    if (error.code !== 'EROFS') throw error
    workspaceWrite = error.code
  }
} else {
  fs.accessSync(cwd, fs.constants.W_OK)
}
fs.writeFileSync(path.join(input.temporary, input.marker), input.marker, { flag: 'wx', mode: 0o600 })
const alias = fs.readFileSync(path.join('/tmp', input.marker), 'utf8') === input.marker
if (!alias) throw Error('原生暂存和 /tmp 并未共享同一目录')
console.log(JSON.stringify({ nativePid: Number(matches[0]), cwd, environment: Object.fromEntries(environment), namespaceMounts,
  workspaceWrite, marker: input.marker, alias }))
`

function webDirectoryPaths(scope: WebScope) {
  assert.match(scope.containerId, /^[0-9a-f]{64}$/)
  const mounts = verifyJourneyMounts(scope.mounts, scope.home, scope.projectWorkspace, { workspaceWritable: scope.workspaceWritable })
  const temporaryHost = mounts.find(mount => mount.Destination === '/tmp')!.Source
  const temporary = '/work/project/.tmp/' + basename(temporaryHost)
  const expectedMounts = mounts.map(mount => ({ destination: mount.Destination, writable: mount.RW }))
    .sort((a, b) => a.destination.localeCompare(b.destination))
  return { temporaryHost, temporary, expectedMounts, permissionMode: scope.workspaceWritable ? 'workspace-write' : 'read-only' }
}

function readMarker(file: string, marker: string) {
  const info = lstatSync(file, { throwIfNoEntry: false })
  if (!info) return undefined
  assert.ok(info.isFile() && info.nlink === 1 && info.size === Buffer.byteLength(marker), '暂存验证文件的类型或长度发生变化')
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const current = fstatSync(fd)
    assert.ok(current.isFile() && current.dev === info.dev && current.ino === info.ino && current.size === info.size
      && readFileSync(fd, 'utf8') === marker, '暂存验证文件身份或字节不符')
    return info
  } finally { closeSync(fd) }
}

export function verifyWebDirectoryEvidence(value: unknown, scope: WebScope) {
  const { temporary, temporaryHost, expectedMounts, permissionMode } = webDirectoryPaths(scope)
  const receipt = value as WebDirectoryReceipt | undefined
  assert.ok(receipt?.containerId === scope.containerId && Number.isSafeInteger(receipt.nativePid) && receipt.nativePid > 0,
    '缺少本次 Web 容器的原生进程目录核验')
  assert.equal(receipt.cwd, '/work/project', '实际原生进程工作目录不符')
  assert.deepEqual(receipt.environment, { HOME: '/var/lib/dsh', DSH_HOME: '/var/lib/dsh', DSH_WORKSPACE_PATH: '/work/project',
    DSH_PERMISSION_MODE: permissionMode, TMPDIR: temporary, TMP: temporary, TEMP: temporary, XDG_CACHE_HOME: temporary + '/xdg-cache' },
  '原生 Web 进程的目录环境与实际挂载不符')
  assert.deepEqual(receipt.namespaceMounts, expectedMounts, '原生 Web 进程的挂载或读写权限不符')
  const { registration } = receipt
  assert.ok(registration?.path === relative(scope.root, temporaryHost) && registration.state === 'active' && registration.kind === 'agent'
    && [registration.identity?.device, registration.identity?.inode, registration.identity?.createdAt].every(Number.isFinite),
  '当前 Web 暂存缺少同一目录的活动 GC 登记')
  assert.ok(/^web-directory-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(receipt.marker) && receipt.alias === true && receipt.hostReadBack === true
    && receipt.workspaceWrite === (scope.workspaceWritable ? 'writable' : 'EROFS'), 'Web 工作区写入权限或暂存宿主回读缺少证据')
  return receipt
}

type WebDirectoryReceipt = {
  containerId: string; nativePid: number; cwd: string; environment: Record<string, string>
  namespaceMounts: { destination: string; writable: boolean }[]
  workspaceWrite: 'writable' | 'EROFS'; marker: string; alias: boolean; hostReadBack: boolean
  registration: NonNullable<ReturnType<typeof inspectTemporaryRegistration>>
}

export function inspectWebDirectoryRuntime(scope: WebScope): WebDirectoryReceipt {
  const { temporary, temporaryHost, expectedMounts, permissionMode } = webDirectoryPaths(scope)
  const path = relative(scope.root, temporaryHost)
  const registration = inspectTemporaryRegistration(scope.root, path, scope.layout)
  assert.ok(registration?.state === 'active' && registration.kind === 'agent', 'Web 容器暂存须先登记为活动')
  const marker = 'web-directory-' + randomUUID()
  assertTemporaryFile(scope.root, join(path, marker), scope.layout)
  const fd = openSync(temporaryHost, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const anchor = '/proc/self/fd/' + fd, info = fstatSync(fd)
    assert.ok(realpathSync(anchor) === temporaryHost && info.dev === registration.identity.device && info.ino === registration.identity.inode
      && info.birthtimeMs === registration.identity.createdAt, '暂存宿主目录与活动 GC 登记不符')
    const file = join(anchor, marker)
    assert.equal(lstatSync(file, { throwIfNoEntry: false }), undefined, '暂存验证文件已存在')
    const input = { cli: dshCliPath, temporary, mounts: expectedMounts, permissionMode, marker }
    try {
      const result = spawnSync('docker', ['container', 'exec', scope.containerId, 'node', '-e', webProcessProbe, JSON.stringify(input)],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000 })
      if (result.status !== 0 || result.error) {
        const detail = (result.stderr ?? '').split('\n').find(line => line.startsWith('Error: ') || line.startsWith('Error response from daemon:'))
        throw new Error(detail ?? '无法读取原生 Web 进程的目录状态', { cause: result.error })
      }
      const outcome = JSON.parse(result.stdout)
      assert.equal(outcome.marker, marker)
      assert.ok(readMarker(file, marker), '容器写入的暂存文件未在登记宿主目录读回')
      assert.deepEqual(inspectTemporaryRegistration(scope.root, path, scope.layout), registration, 'Web 核验期间暂存登记发生变化')
      const receipt: WebDirectoryReceipt = { ...outcome, containerId: scope.containerId, registration, hostReadBack: true }
      verifyWebDirectoryEvidence(receipt, scope)
      return receipt
    } finally {
      if (readMarker(file, marker)) unlinkSync(file)
    }
  } finally { closeSync(fd) }
}
