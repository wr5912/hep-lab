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
        ...['session-create', 'prompt-submit', 'upstream-429', 'upstream-retry', 'upstream-200'].map((step, index) => ({ step, atMs: 100 + index })),
        { step: nativeManagementApprovalStep, atMs: 17_900 },
        { step: 'native-sandbox-landlock-partial', atMs: 18_000 },
        { step: nativeManagementToolsStep, atMs: 18_000 },
        { step: 'verified', atMs: 18_010 },
      ] : []),
      ...(name === 'postgres-offline' ? ['database-seed', 'instance-list-ready', 'control-projection', 'database-stop',
        'offline-reads', 'offline-rejections', 'offline-restart', 'offline-session', 'database-restart', 'database-readback', 'verified']
        .map((step, index) => ({ step, atMs: 100 + index })) : []),
      ...(name === 'optional-plugin' ? ['optional-failure-isolation', 'native-session', 'plugin-apply-request', 'second-instance',
        'duplicate-rejection', 'rollback-request', 'rollback-readback', 'required-dependency', 'required-start', 'instance-readback']
        .map((step, index) => ({ step, atMs: 100 + index })) : []),
      { step: 'cleanup', atMs: 19_999 },
      { step: 'cleanup-complete', atMs: 20_000 },
    ] })),
    results: scenarioIds.map(id => ({ id, status: 'passed', passed: 1, runId,
      ...(id === 'supervisor-restart' ? { recoveryMs: 8_000, healthRecoveryMs: 18_000 } : {}) })),
  }
}
