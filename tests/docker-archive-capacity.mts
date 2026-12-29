import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createZstdDecompress } from 'node:zlib'
import { readSelectedZipFiles } from '../harness-engineering-platform/packages/tooling/hep-deploy/zip.mts'

async function measureMember() {
  const path = (process.env.TAR_FILENAME ?? '').replace(/^\.\//u, '')
  const input = process.stdin.iterator()
  if (!path.startsWith('blobs/sha256/') && !path.endsWith('/layer.tar')) {
    for await (const chunk of input) void chunk
    if (path === 'manifest.json' || path === 'index.json') console.log('manifest')
    return
  }
  const first = await input.next()
  const magic = first.done ? '' : first.value.subarray(0, 4).toString('hex')
  const filters = magic.startsWith('1f8b') ? [createGunzip()] : magic === '28b52ffd' ? [createZstdDecompress()] : []
  const bytes = (async function* () {
    if (!first.done) yield first.value
    yield* input
  })()
  let size = 0
  await pipeline(Readable.from(bytes), ...filters, async chunks => {
    for await (const chunk of chunks) size += chunk.length
  })
  console.log(size)
}

async function measureTar(stream: Readable) {
  // GNU tar 将每个普通成员流送到 TypeScript 计量器，不在宿主解包。
  const child = spawn('tar', ['--extract', '--file=-', '--to-command=exec "$HEP_CAPACITY_NODE" "$HEP_CAPACITY_ENTRY" --member'], {
    env: { ...process.env, HEP_CAPACITY_NODE: process.execPath, HEP_CAPACITY_ENTRY: fileURLToPath(import.meta.url) },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const exit = once(child, 'close')
  const consume = async () => {
    let manifest = false, expanded = 0
    const { createInterface } = await import('node:readline')
    for await (const line of createInterface({ input: child.stdout })) {
      if (line === 'manifest') manifest = true
      else {
        const bytes = Number(line)
        if (!/^[0-9]+$/u.test(line) || !Number.isSafeInteger(bytes + expanded)) throw new Error('Docker 镜像层容量记录无效')
        expanded += bytes
      }
    }
    if (!manifest) throw new Error('Docker 镜像归档缺少清单')
    return expanded
  }
  try {
    const [, expanded, [code]] = await Promise.all([pipeline(stream, child.stdin), consume(), exit])
    if (code !== 0) throw new Error('Docker 镜像层展开容量读取失败')
    return expanded
  } catch (error) {
    child.kill()
    throw error
  }
}

async function main([zip, ...archives]: string[]) {
  if (!zip || !archives.length) throw new Error('Docker 镜像归档容量核对需要 ZIP 与镜像条目路径')
  const selected = new Set(archives)
  const images: { archive: string; archiveBytes: number; expandedBytes: number }[] = []
  const seen = await readSelectedZipFiles(zip, name => selected.has(name) ? Number.MAX_SAFE_INTEGER : undefined,
    async (archive, stream, archiveBytes) => { images.push({ archive, archiveBytes, expandedBytes: await measureTar(stream) }) })
  if (seen.size !== selected.size) throw new Error('ZIP 缺少待核对的 Docker 镜像归档')
  const bytes = images.reduce((total, image) => total + image.archiveBytes + image.expandedBytes, 0)
  if (!Number.isSafeInteger(bytes)) throw new Error('Docker 镜像容量超出支持范围')
  console.log(JSON.stringify({ bytes, images }))
}

try {
  const args = process.argv.slice(2)
  if (args[0] === '--member') await measureMember()
  else await main(args)
} catch (error) {
  console.error((error as Error).message)
  process.exitCode = 1
}
