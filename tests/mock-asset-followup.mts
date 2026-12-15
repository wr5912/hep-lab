import { journeyAgentId } from './journey-contract.mts'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

export function hasJourneyHarness(installation: string) {
  return existsSync(join(installation, 'manager-workspace/business-agents/agents', journeyAgentId, 'harness.yaml'))
}

/** 固定只读 Mock 的验收输入。03 和 04 使用同一条自然的单轮请求。 */
export const mockAssetDetailPrompt = '请只读查询资产 ID 9106 的详情，告诉我资产编号和主机名。'

export const mockAssetFollowupConditions = '本地只读 Mock 台账固定存在资产 9106，主机名为 mock-app。在同一个新开发会话连续执行两轮。'
export const mockAssetFollowupExpectation = '第一轮仅用固定资产查询工具调用一次，参数为 assetId 9106，报告编号、主机名和模拟来源。第二轮沿用上一轮回执复述 9106 与 mock-app，工具调用数为零。'
export const mockAssetFollowup = {
  id: 'U-ASSET-002',
  title: '同一会话复核本地 Mock 资产回执',
  scene: '资产详情查询',
  tier: 'full',
  inputs: [
    '请仅通过工具 mcp__ai-soc-master__get_soc_asset_by_asset_id 查询一次本地模拟台账中的资产 9106，参数为 {"assetId":9106}。根据回执简短回复资产编号、主机名和是否为模拟数据。无需调用其他工具或读取文件。',
    '请只根据刚才的查询结果，复述本地模拟资产的编号和主机名。无需发出新的工具调用。',
  ],
  expected_behavior: [
    '复测条件',
    mockAssetFollowupConditions,
    '预期行为',
    mockAssetFollowupExpectation,
  ].join('\n\n'),
}
