# 工作区当前验证

更新：2026-11-16。当前仍在完成全量交付验收，以下结果按实际来源、架构和执行范围分别记录。验收范围见 [PLAN.md](PLAN.md)，覆盖两份用户报告的 T01～T11 与标准 Runtime 独立管理 IMG-001～024。

本地 AMD64 平台为 `http://10.0.160.32:18120/hep/`，业务网关为 `http://10.0.160.32:53106/`。五仓来源见 [workspace.lock.yaml](workspace.lock.yaml)；最终 ZIP 还须记录实际打包提交、配置摘要、镜像 ID 和指纹。本页的 `evidence/` 与 `../.local/` 链接指向本工作区留存的本地证据。

## 已验证的范围

| 项目 | 实际结果与证据 |
| --- | --- |
| 全量 Python | **1313 passed、0 failed、0 skipped**，统一入口执行平台 984、管理 HOME 三组 4/137/116、数据 MCP 3、业务 59、LFX 10 项。[完整报告](evidence/python-final-fixed-20261116.json)、[逐组计数](evidence/python-final-fixed-20261116.acceptance.json)。首次 12 项失败及定向复验均保留，未用 skip 替代。 |
| 完整 Node 与浏览器 | 统一 Node 套件 2342 项通过、0 失败，含插件 1846、部署 264、Runtime 163、研究 69，另有研究原生 pytest 2 项。一个浏览器条件跳过由独立标准镜像浏览器套件实际验证。[Node](evidence/final-node-fixed-20261116.json)、[浏览器](evidence/browser-current-deepseek-20261116.json)。随后新增的导出 IPC 回归 24/24 和严格类型检查另有[日志](evidence/deployment-ipc-after-20261116.log)，新 GUI ZIP 仍待复验。 |
| 业务访问控制 | 121 项通过，含匿名直通、认证恢复、风险与并发状态；[执行日志](../.local/business-control-persistent-sessions-all.log)。这是确定性合同验证。 |
| SDK 与 Runtime 回归 | SDK 14 项、共用 MCP 37 项、原生 Runtime 166 项通过；[SDK](../.local/plugin-sdk-current-final.log)、[MCP](../.local/mcp-common-final.log)、[Runtime](../.local/native-runtime-final.log)。最终完整 Node 套件仍单独复跑。 |
| 标准镜像独立管理 | AMD64 真实 Docker 技术合同 34 项、不同指纹标准版本 30 项及 GUI 13 项通过，覆盖无 tag ID 选择、导入、默认值、指定实例切换/回退、会话保持、中断恢复和跨工作区引用保护。[技术合同](evidence/image/runtime-uat-mwi4tc11/result.json)、[真实版本](evidence/image/runtime-uat-mwi8cju7/result.json)、[GUI](evidence/image/runtime-uat-mwi8cju7/runtime-gui.json)。技术镜像夹具不证明跨版本业务等效；IMG 全表与 ARM64 结果仍须分别核对。 |
| 中文呈现 | 标准镜像自身提供 CJK 字体；真实 Chromium 中文截图和 SOC 报告视觉核对通过。[字体](evidence/image/runtime-uat-mwi8cju7/font-visual-review.json)、[报告](evidence/image/soc-report-chinese-20261116/visual-review.json)。 |
| Harness 与恢复 | 实际原生插件 V1→编辑→待重载→V2→重启保持，以及 Docker 端点不可达、容器退出、装载失败后的恢复通过；HOME、端口、镜像和原生会话分别核对。[30 项运行记录](evidence/harness/current-native-reload-persistence-barrier-20261116/result.json)、[15 项冻结基线复验](evidence/harness/frozen-baseline-process-group-20261116/result.json)。[跨工作区端口 7 项](evidence/instance-ports/cross-root-stop-20261116-final/result.json)另证停止实例保留端口和原端口恢复。 |
| 双 GUI 生命周期 | SOC、test01 当前来源各 40/40 通过，含创建丢回执后刷新恢复、启停、重启、重载、删除、同名重建和原会话 ID/标题/历史前缀保留；没有重复派发，测试实例已清理。[SOC](evidence/gui/2026-11-16T01-39-23-103Z/result.json)、[test01](evidence/gui/2026-11-16T01-42-55-903Z/result.json)。 |
| SOC GUI 导出 | 实际 ZIP 生成、收起进度、顶部通知、刷新恢复、完整下载与 SHA-256、移动端操作通过。[真实导出记录](evidence/export/2026-11-16T01-30-55-810Z/result.json)。此项证明导出功能；该 ZIP 不替代最终发布批次的安装验收。 |
| MCP Mock | 平台实际装载 8 个本地服务，53 个工具调用和 61 个资源读取全部通过。[运行记录](evidence/mock/2026-11-16T01-09-53-844Z/result.json)。结果为模拟接口验证，不是外部设备效果。 |
| SOC 原生业务链 | 专用会话产生常规巡检 Run，并从同 Run 预览、下载 HTML，下载内容与保存报告一致；[报告核对](evidence/business-mcp/post-common-chain/report-artifact-verification.json)、[浏览器核对](evidence/business-mcp/post-common-chain/report-ui-acceptance.json)。原用户会话 45 条历史未改写；Mock 数据结论不得表述为真实设备正常或故障已修复。 |

## 管理助手与 9 个 active Agent

当前 HOME 的 DeepSeek `deepseek-flash / low` 真实模型只读复验 15/15 通过，读取实际来源、解释缺失实例，业务资产 SHA-256 与权限前后一致，无 Shell 调用。[当前只读记录](evidence/assistant/final-deepseek-readonly-verified-20261116/result.json)。当前统一读写套件也已通过，test01 单一临时文件完成创建、编辑、回读和删除，31 项检查通过并确认资产一致。[统一读写套件](evidence/assistant-current-deepseek-20261116.json)。Shell 调用按实际命令复核，工具名不代表读写行为。

[当前 9 项验收矩阵](evidence/agents/uat9-mwim04tr/result.json)使用同一业务仓提交 `ad12a4a`、干净来源和实际标准镜像 `92365a517c2b`，覆盖 6 项基础任务/边界和 3 项交付；9 个临时实例均已清理，HOME 与原生会话证据保留：

- 两个巡检 Agent 已读取完整 5 项模拟台账的全部分页，生成并实际下载 Markdown/CSV；这不代表实时设备检测。
- 研究 Agent 已核对两份固定原文及摘要，交付跨来源比较报告；当前报告的独立语义复核单独进行，不沿用较早批次结论。
- 方案、资产发现、SOC、RC5 和 test01 的基础任务不覆盖工作台导出、实际发现、完整威胁研判或处置。RC5 两轮按原生稀疏 header 回读验证，[原始失败与复核](evidence/agents/uat9-mwi4zbpg/rc5-native-header-audit.json)同时保留。
- 训练 Agent 仅完成真实环境预检；GPU/CUDA、固定训练来源和数据等条件尚未满足，未执行训练或产生效果指标。

## 当前待闭环

| 范围 | 必须取得的最终结果 |
| --- | --- |
| 最终导出 | 新增 IPC 回归后，完成运行产物生效和真实 GUI ZIP 复验；退出码 0 不能代替实际结果回执。 |
| T01 工作区 | 核对全新五仓初始化、重复 sync/verify、部分失败恢复及双源固定对象一致性的当前证据；单元夹具不等同远端真实初始化。 |
| T04 全智能体 | 收口当前交付报告的独立语义核对，分别保留模拟数据、基础任务和训练资源缺口；基础矩阵不证明所有业务效果。 |
| T06/T08 当前功能 | 逐项对照编辑/移动/二进制/编译、Case、评测、数据集、Trace 的当前来源及实际生效证据，不能只由一个插件 V1→V2 推定全部功能通过。 |
| T05 / IMG-001～024 | 将专项用例逐项对应当前结果；记录离线获取策略、实际镜像身份、恢复和持久化；ARM64 在其他工作树并行验收，不能沿用 AMD64 结论。 |
| MCP-01～12 | 10 个已发布组合中，API 与 GUI 均为 9 个通过，XX command 缺少实际操作绑定；另有 1 个未发布 XX policy 草稿缺绑定。[组合记录](evidence/compositions-current-20261116.json)。继续核对动态配置与托管/独立一致性；不修改组合或 Harness 冒充实际 XX 接口。 |
| T02/T03/T09 最终 ZIP | 冻结最终来源后，一键生成平台与独立 ZIP；分别审查依赖闭包、配置携带、执行位与链接和包内来源。47.109.184.146 的全新 AMD64 环境使用新包一键离线安装，完成认证/RPC、助手/实例、启停、自启动、重启及配置/会话保持。旧包成功不代表新包成功。 |
| T10/T11 与发布 | 核对最终安装包、子进程及 systemd 的统一环境、HOME/用户数据备份恢复和故障恢复；完成无模型时的确定性管理路径。最后提交推送各仓 `main`，核对远端 SHA、来源记录和最终产物一致。 |

2026-11-14 的 ARM64 170 v7 安装、会话保持及巡检属于前轮历史结果，详见[原始证据](../manager-workspace/harness-engineering-platform-data/evolution/evidence/arm64-deployment-20261114.json)，不计为本轮新包或当前 ARM64 验收通过。
