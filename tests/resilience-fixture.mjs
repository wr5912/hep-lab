import { randomUUID } from 'node:crypto'
import { nativeManagementApprovalStep, nativeManagementToolsStep, resilienceSchemaVersion, scenarioIds } from '../harness-engineering-platform/tests/support/resilience-contract.mts'

export function resilienceFixture(commit, runtimeImage) {
  const runId = randomUUID()
  return {
    schemaVersion: resilienceSchemaVersion, runId, mode: 'full', status: 'passed', commit, runtimeImage, dirty: false, complete: true,
    stages: ['load', 'source', ...(runtimeImage ? ['runtime-image'] : []), 'dsh', 'postgres-image', 'lfx', 'dependencies', 'build',
      ...scenarioIds, 'source-recheck'].map(name => ({ name, status: 'passed', steps: [
      ...(name === 'supervisor-restart' ? [
        { step: 'sigkill', atMs: 900 },
        { step: 'process-recovered', atMs: 18_900, elapsedMs: 8_000 },
        { step: 'http-recovered', atMs: 18_900, elapsedMs: 18_000 },
      ] : []),
      ...(name === 'model-429' ? [
        { step: nativeManagementApprovalStep, atMs: 17_900 },
        { step: 'native-sandbox-landlock-partial', atMs: 18_000 },
        { step: nativeManagementToolsStep, atMs: 18_000 },
      ] : []),
      { step: 'cleanup-complete', atMs: 20_000 },
    ] })),
    results: scenarioIds.map(id => ({ id, status: 'passed', passed: 1, runId,
      ...(id === 'supervisor-restart' ? { recoveryMs: 8_000, healthRecoveryMs: 18_000 } : {}) })),
  }
}
