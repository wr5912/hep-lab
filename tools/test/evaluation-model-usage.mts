import { createRequire } from 'node:module'

const require = createRequire(new URL('../../harness-engineering-platform/package.json', import.meta.url))

export function evaluationModelUsage() {
  return require('@harness-engineering-platform/hep-evaluation/model-usage')
}
