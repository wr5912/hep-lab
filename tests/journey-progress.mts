import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { journeyAgentId } from './journey-contract.mts'

type Batch = { id: string; archiveSha256: string; manifestSha256: string; environment: string; version?: number; standalone?: unknown }
type Cursor = { runId: string; startedAt: string; agentId: string; batch?: Batch }
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

function writeCursor(path: string, cursor: Cursor) {
  const temporary = `${path}.${randomUUID()}.tmp`
  writeFileSync(temporary, JSON.stringify(cursor) + '\n', { mode: 0o600, flag: 'wx' })
  try { renameSync(temporary, path) }
  finally { rmSync(temporary, { force: true }) }
}

function lease(path: string) {
  const fd = openSync(path, constants.O_CREAT | constants.O_NOFOLLOW | constants.O_RDWR, 0o600)
  try {
    assert.ok(fstatSync(fd).isFile(), '旅程报告锁必须是普通文件')
    // flock 锁定本进程仍持有的文件描述，正常退出或进程终止时均由内核释放。
    const lock = spawnSync('flock', ['-n', '-E', '75', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] })
    if (lock.error) throw lock.error
    assert.ok(lock.status !== 75, '此旅程报告已有进程正在写入')
    assert.equal(lock.status, 0, '无法锁定旅程报告')
    return () => closeSync(fd)
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

export function openJourneyProgress(directory: string, restart: boolean) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  assert.equal(realpathSync(directory), directory, '旅程证据目录须为真实路径')
  const release = lease(join(directory, 'chain.lock'))
  const path = join(directory, 'chain-progress.json')
  try {
    const hasCursor = existsSync(path)
    const resume = !restart && hasCursor
    if (hasCursor) assert.ok(lstatSync(path).isFile() && realpathSync(path) === path, '续跑记录必须是普通文件')
    const previous: Cursor | undefined = hasCursor ? JSON.parse(readFileSync(path, 'utf8')) : undefined
    if (previous) assert.match(previous.runId, uuid)
    const cursor: Cursor = resume ? previous!
      : { runId: randomUUID(), startedAt: new Date().toISOString(), agentId: journeyAgentId }
    assert.ok(uuid.test(cursor.runId) && Number.isFinite(Date.parse(cursor.startedAt)) && cursor.agentId === journeyAgentId,
      '续跑记录与本轮旅程对象不符，请指定 --restart 开始新批次')
    return { ...cursor, resume, previousRunId: restart ? previous?.runId : undefined, release, bind(batch: Batch) {
      if (cursor.batch && !isDeepStrictEqual(cursor.batch, batch)) throw Error('续跑候选包或环境已变化，请指定 --restart 开始新批次')
      if (!cursor.batch) {
        writeCursor(path, { ...cursor, batch })
        cursor.batch = batch
      }
    } }
  } catch (error) {
    release()
    throw error
  }
}
