# 工作区验证记录

更新：2026-11-16。实现与五仓 main 发布由本轮收口，后续打包、部署及全量验收由用户执行。完整范围见 [PLAN.md](PLAN.md)。下列历史路径标记了原始证据的位置。单元测试、原生运行、真实模型和外部业务效果分别记录。

完整套件的结果对应各记录中的来源；后续并行主线提交已合并，最终源码的全量验收由用户执行。

## 已执行检查

| 范围 | 结果与证据 |
| --- | --- |
| Python 全量 | **1365 passed，0 skipped**。报告（历史留存路径 `evidence/resume-20261116/python-warnings-verified.json`）。之后来源获取与构建诊断、平台启动等直接消费者另有针对性回归，不将重叠集合相加。 |
| Node 全量 | 插件 **1857 passed**、部署 **340 passed**、Runtime **165 passed**、研究 **75 passed**、业务 **18 + 156 passed**；类型检查通过。业务公开入口另执行 pytest **59 passed**。报告（历史留存路径 `evidence/resume-20261116/node-runtime-final-current.json`）。插件中一个条件浏览器用例由独立浏览器套件执行。 |
| 原生浏览器 | 当前实际 Runtime 内 **3/3**、0 skipped，覆盖浏览器工具、登录操作及中文截图。报告（历史留存路径 `evidence/resume-20261116/browser-runtime-final-current.json`）。 |
| 本地 GUI | 18120 当前 SOC 来源的创建、持久回执、启停、重启、删除及会话保持通过。报告（历史留存路径 `evidence/resume-20261116/gui-warning-live-current.json`）。先前 SOC/test01 各 40 项的双来源记录仍保留在 evidence/gui/。 |
| 最后针对性检查 | 知识缓存保留与失败恢复、镜像驱动支持合计 **14/14**；报告目录贯通及 MCP/deploy 合同 **30/30**；最终类型检查通过。缓存与镜像支持（历史留存路径 `../.local/resume-20261116/final-targeted-handoff.log`）、入口与MCP（历史留存路径 `../.local/resume-20261116/mcp-report-storage-reviewed.log`）。这些检查不代表最终 ZIP 已验收。 |
| 工作区与工具 | 五仓真实 Git 工作区初始化/重复执行/失败恢复专项 **14/14**；ARM64 的统一环境 **19/19**，实际 pnpm 11 使用 npmmirror。dirty 和来源漂移只提醒。 |
| 管理助手 | 当前 HOME 的真实 DeepSeek Flash / low 只读管理 **20/20**，核对原生选择、实际请求 header、来源读取和缺失实例处理。记录（历史留存路径 `evidence/assistant/current-home-deepseek-low-scoped-20261116/result.json`）。此前受控 test01 文件读写记录单独保留。 |
| Mock | 独立干净发布树 **219/219**，包含请求 origin/root_path、认证与进程归属检查；mock_service main 已发布。八个既有 Mock 服务未重启。发布记录（历史留存路径 `../.local/resume-20261116/mock-soc-publication.json`）。 |

## 运行与业务边界

- 本地平台已恢复运行，登录 HTTP 200；原有业务实例入口可达。平台镜像审计只读报告，诊断失败不停止容器或阻止启动。
- 已有 Runtime 切换、回退、进程中断恢复及会话保持的真实 Docker 记录见技术合同（历史留存路径 `evidence/image/runtime-uat-mwitxgvh/result.json`）。最新仅提醒策略的完整 IMG 矩阵交由用户执行；本轮更新了直接消费回执的测试驱动。
- 真实 SOC 常规巡检产生可读 Run 与 HTML/JSON 报告，记录（历史留存路径 `evidence/business-mcp/resumed-routine-deepseek-20261116/result.json`）。Mock 的 simulated=true、sideEffect=false 只证明模拟业务链，不代表外部设备已检查或变更。
- 9 个 active Agent 的基础任务、研究交付及训练预检有各自记录；训练缺少实际 GPU/数据条件，没有训练效果结论。当前研究交付的独立复核见研究记录（历史留存路径 `evidence/agents/uat9-mwin4e5y/semantic-review.json`）。
- MCP 组合原有 API/GUI 记录为 9 个已绑定组合通过；未绑定的 XX 示例保留配置缺口。记录（历史留存路径 `evidence/compositions-current-20261116.json`）。新增托管/独立动态地址、前缀、凭据及故障矩阵的驱动已提交，最终 ZIP 实际矩阵由用户执行。

## 打包交接

- 本轮最终 AMD64 all 打包和 ARM64 R7 均按用户安排正常中止，保留原始失败/中断状态、日志与缓存；部分 ZIP 不是可交付安装包。
- 47.109.184.146 本轮只有只读环境查询，没有传输、安装或启停；新包的离线安装、默认 Runtime、管理助手、实例、自启动和重启保持由用户验证。
- 已保留 AMD64 实际 Runtime、正式资源缓存与官方 Git 对象缓存。刷新运行资源会保留已有知识目录，避免再次抓取已缓存资料；另保留从既有 ZIP 恢复的真实知识副本。
- 新安装通过现有选择 API 绑定实际随包镜像；更新保留现场默认镜像。文件摘要、权限记录、版本、来源、标签和指纹差异只提醒，真实读取、解析及执行失败保留原始结果。
- 五仓来源在发布后更新 [workspace.lock.yaml](workspace.lock.yaml)；以用户新生成 ZIP 内的实际冻结来源与执行回执验收，不将本页历史记录当成新包通过结论。
