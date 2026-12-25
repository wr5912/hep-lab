import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'

type PlatformRpc = (method: string, payload?: Record<string, unknown>) => Promise<unknown>
type AnonymousRpc = (method: string, payload?: Record<string, unknown>) => Promise<{ status: number; ok: boolean }>
type ModelSelection = { provider: string; model: string; reasoningEffort?: string }
type ModelRoute = Pick<ModelSelection, 'provider' | 'model'>
type BusinessDefaultReceipt = { business_default: ModelSelection | null; business_model_revision: string; migration_required: boolean }
type ModelDirectory = {
  catalog: {
    routableProviders: string[]
    groups: { id: string; models: { id: string; reasoning?: { efforts: { id: string }[]; defaultEffort?: string } }[] }[]
  }
  model_unavailable?: Record<string, string>
  provider_readiness: Record<string, { state: string }>
  platform_default: ModelSelection
  business_allowed: ModelRoute[]
} & BusinessDefaultReceipt
type RuntimeImage = { id: string; arch: string; os?: string; role?: string; fingerprint: string; standard?: boolean; local?: boolean }
type RuntimeDirectory = { environment: string; selected?: RuntimeImage | null; items: RuntimeImage[] }
type ProviderConfiguration = { configured: boolean; timeoutMs?: number }
type ControlConfiguration = {
  schemaVersion: number; enabled: boolean; agents: unknown[]
  authentication: ProviderConfiguration; identityTrust: ProviderConfiguration
}
type ControlStatus = { revision: string; configuration: ControlConfiguration }

export const journeyModel = { provider: 'local-qwen', model: 'Qwen3.8-27B', reasoningEffort: 'off' } as const
export const journeyModelBaseUrl = 'http://172.16.138.233:8000/v1'
// 原生 OpenAI 客户端要求非空值。该本地验收端点无需鉴权。
export const journeyModelEnvironment = { LOCAL_LLM_API_KEY: 'no-auth' } as const

function blocked(message: string): never { throw Object.assign(new Error(message), { state: 'blocked' }) }

function journeyModelSelection(directory: ModelDirectory): ModelSelection {
  const { provider, model, reasoningEffort } = journeyModel
  const entry = directory.catalog.groups.find(item => item.id === provider)?.models.find(item => item.id === model)
  if (directory.catalog.routableProviders.includes(provider) && directory.provider_readiness[provider]?.state !== 'missing_api_key'
    && !directory.model_unavailable?.[JSON.stringify([provider, model])]
    && entry?.reasoning?.efforts.some(item => item.id === reasoningEffort)) {
    return journeyModel
  }
  return blocked('隔离平台没有可路由且支持关闭推理的本地 Qwen3.8-27B')
}

export async function configureImageAndAssistant({ platform, imageId, environment, arch }: {
  platform: PlatformRpc; imageId: string; environment: string; arch: 'amd64' | 'arm64'
}) {
  assert.match(imageId, /^sha256:[a-f0-9]{64}$/, '01 交接必须给出实际 Runtime Image ID')
  const request = { image: imageId, environment, arch }
  const { image } = await platform('instances/runtime-images/inspect', request) as { image: RuntimeImage }
  assert.ok(image?.standard && image.id === imageId && image.arch === arch && image.os === 'linux', '实际镜像须通过当前平台的标准 Runtime 校验')
  assert.match(image.fingerprint, /^sha256:[a-f0-9]{64}$/, '实际镜像须有标准 Runtime 构建指纹')
  const applied = await platform('instances/runtime-images/select', request) as { selected?: RuntimeImage }
  assert.equal(applied.selected?.id, imageId, '标准 Runtime 选择回执须对应 01 的镜像')
  const runtime = await platform('instances/runtime-images/list', { environment, arch }) as RuntimeDirectory
  assert.equal(runtime.environment, environment, 'Runtime 列表应对应本次验收环境')
  assert.ok(runtime.selected?.local && runtime.selected.id === imageId && runtime.selected.arch === arch
    && runtime.selected.fingerprint === image.fingerprint, '标准 Runtime 选择必须从实际镜像列表回读')
  assert.ok(runtime.items.some(item => item.id === imageId && item.standard && item.fingerprint === image.fingerprint), '当前平台目录必须登记已校验的 01 标准镜像')

  const before = await platform('models/list') as ModelDirectory
  const selection = journeyModelSelection(before)
  const saved = await platform('models/saveDefault', { selection }) as { platform_default: ModelSelection }
  assert.deepEqual(saved.platform_default, selection, '管理助手默认模型保存回执须匹配原生选择')
  const after = await platform('models/list') as ModelDirectory
  assert.deepEqual(after.platform_default, selection, '管理助手默认模型应从已生效目录回读')
  assert.equal(after.business_model_revision, before.business_model_revision, '管理助手配置不能改写业务默认模型')
  return { image: { id: image.id, arch: image.arch, role: image.role, fingerprint: image.fingerprint },
    environment, selection, providerReadiness: after.provider_readiness[selection.provider]?.state ?? 'unknown',
    ...(after.business_model_revision ? { businessModelRevision: after.business_model_revision } : {}) }
}

function businessRoute(directory: ModelDirectory, selection: ModelSelection | null) {
  const providerReadiness = selection ? directory.provider_readiness[selection.provider]?.state ?? 'unknown' : null
  const model = selection && directory.catalog.groups.find(item => item.id === selection.provider)?.models.find(item => item.id === selection.model)
  const selectable = Boolean(selection && model && directory.business_allowed.some(item => item.provider === selection.provider
    && item.model === selection.model) && (selection.reasoningEffort === undefined
    || model.reasoning?.efforts.some(item => item.id === selection.reasoningEffort)))
  return { selection, providerReadiness, selectable, ready: selectable && (providerReadiness === 'ready' || providerReadiness === 'runtime_check') }
}

export function observeBusinessDefault(directory: ModelDirectory) {
  assert.match(directory.business_model_revision, /^[a-f0-9]{64}$/, '业务默认模型须提供当前修订摘要')
  assert.equal(typeof directory.migration_required, 'boolean', '业务默认模型须提供迁移状态')
  return { ...businessRoute(directory, directory.business_default), revision: directory.business_model_revision,
    migrationRequired: directory.migration_required }
}

export async function configureBusinessDefault({ platform, testedSelection }: { platform: PlatformRpc; testedSelection: ModelSelection }) {
  const directory = await platform('models/list') as ModelDirectory
  assert.deepEqual(directory.platform_default, testedSelection, '业务默认模型配置前的管理助手选择须匹配实际已调用的模型')
  const before = observeBusinessDefault(directory)
  const selection = testedSelection
  const alreadyApplied = before.ready && !before.migrationRequired && isDeepStrictEqual(before.selection, selection)
  let saveReceipt: { selection: ModelSelection; revision: string } | undefined
  if (!alreadyApplied) {
    if (!businessRoute(directory, selection).ready) {
      blocked('业务默认模型未就绪，已验证的管理助手模型无法用于业务实例；请在设置 → 模型中确认可用于业务的模型')
    }
    const saved = await platform('models/saveBusinessDefault', { selection, revision: before.revision }) as BusinessDefaultReceipt
    assert.deepEqual(saved.business_default, selection, '业务默认模型保存回执须匹配提交的选择')
    assert.match(saved.business_model_revision, /^[a-f0-9]{64}$/, '业务默认模型保存回执须有修订摘要')
    assert.equal(saved.migration_required, false, '业务默认模型保存后应完成配置迁移')
    saveReceipt = { selection, revision: saved.business_model_revision }
  }
  const refreshed = await platform('models/list') as ModelDirectory
  assert.deepEqual(refreshed.platform_default, testedSelection, '保存业务默认模型时管理助手选择不得变化')
  const after = observeBusinessDefault(refreshed)
  assert.deepEqual(after.selection, selection, '业务默认模型须从已生效目录回读')
  assert.equal(after.revision, saveReceipt?.revision ?? before.revision, '回读的业务默认模型修订须匹配配置回执')
  assert.ok(after.ready && !after.migrationRequired, '回读的业务默认模型须在可用目录中且连接配置可投影')
  return { action: saveReceipt ? 'saved' : 'preserved', before, after, ...(saveReceipt ? { saveReceipt } : {}) }
}

export async function configureRuntimeAccess({ platform, anonymous }: { platform: PlatformRpc; anonymous: AnonymousRpc }) {
  const method = 'mcp/control/saveConfiguration'
  const before = await platform('mcp/control/status') as ControlStatus
  const config = before.configuration
  assert.ok(config.schemaVersion === 1 && typeof config.enabled === 'boolean' && Array.isArray(config.agents), '运行权限配置须可读取')
  assert.match(before.revision, /^[a-f0-9]{64}$/, '运行权限配置须提供当前修订摘要')
  const provider = (['authentication', 'identityTrust'] as const).find(kind => config[kind]?.configured)
    ?? blocked('隔离平台尚未登记身份认证或身份信任提供方，无法保存其运行超时')
  const timeoutMs = 1750
  const request = { revision: before.revision, enabled: config.enabled, agents: config.agents, [provider]: { timeoutMs } }
  const saved = await platform(method, request) as ControlStatus
  assert.equal(saved.configuration[provider].timeoutMs, timeoutMs, '管理身份保存的运行参数须进入回执')
  const denied = await anonymous(method, { ...request, revision: saved.revision, [provider]: { timeoutMs: timeoutMs + 250 } })
  assert.ok(!denied.ok && (denied.status === 401 || denied.status === 403), '匿名调用必须被拒绝修改运行参数')
  const after = await platform('mcp/control/status') as ControlStatus
  assert.equal(after.revision, saved.revision, '拒绝后运行权限配置修订不得变化')
  assert.deepEqual(after.configuration, { ...config, [provider]: { ...config[provider], timeoutMs } }, '回读须匹配已保存参数并保留原有授权和其他设置')
  return { provider, timeoutMs, revision: after.revision, permission: { ownerSave: true, anonymousStatus: denied.status } }
}
