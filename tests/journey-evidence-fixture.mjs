import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'

// 旅程持久回执使用隔离验收根，写入时仍执行实际存储合同。
export function journeyEvidenceFixture(t) {
  const directory = join(import.meta.dirname, '../.hep/operations')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const root = mkdtempSync(join(directory, 'zz-test-journey-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}
