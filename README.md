# hep-lab

在同一台开发机上准备七个独立 Git 工作树，启动 Harness 工程平台，验证改动并生成离线交付包。仓库分工见 [研发指引](AGENTS.md)。跨仓评审见[七仓审查原则](REVIEW.md)，编写或修改说明先核对[保留与退役条件](REVIEW.md#文档保留与退役)。

## 开发环境

在 Linux x64 或 ARM64 上准备 Bash、Git、tar、gzip、摘要工具和任一下载工具（curl、wget 或 Python 3）。入口复用兼容的 Node.js 和 Python，缺失时下载到 `.hep/toolchain/`。平台服务还需要[程序仓所列依赖](https://github.com/wr5912/harness-engineering-platform/blob/feat/PLATFORM-quasi-production-20261122/README.md)。

```bash
git clone --branch feat/PLATFORM-quasi-production-20261122 https://github.com/wr5912/hep-lab.git
cd hep-lab
./tools/hep-lab workspace init
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace verify --fast
./tools/hep-lab workspace doctor
```

`init` 按[来源清单](.hep/sources.json)和[版本锁](.hep/workspace.lock.yaml)准备缺少的子仓，保留已有工作树。新终端先加载环境。下载需要代理时用 `source ./tools/hep-env.sh --proxy http://127.0.0.1:7897`，用 `source ./tools/hep-env.sh` 关闭。使用程序仓的引导脚本时以 `--ref feat/PLATFORM-quasi-production-20261122` 选择同一控制仓分支。

```text
hep-lab/
├── .agents/skills/                     # 共享研发方法
├── .hep/                               # 来源、版本锁和工作区管理文件
├── .tmp/                               # 本机缓存和临时工作文件
├── harness-engineering-platform/        # 程序、宿主适配器、工具与平台测试
├── harness-engineering-platform-data/   # 来源登记、环境配置、MCP 分组与当前编排
├── platform-manager-dsh-home/           # 管理助手原生 DSH HOME
├── dsh-platform-plugins/                # 平台插件源码
└── manager-workspace/                   # 管理助手唯一原生工作区
    ├── .manager-workspace
    ├── business-agents/                 # 各智能体的设计、验收与 Harness
    ├── dsh-business-plugins/            # 业务插件源码
    └── .tmp/                           # 按任务创建
```

管理助手通过平台接口查阅授权数据和编排。开发者共用业务工作树，按本人身份提交。会话和附件按归属授权。业务 Web 实例默认 HTTP、无需登录，访问协议与登录方式分别配置。

## 同步与验证

控制仓的 `git status` 只显示本仓改动。联合更新前先核对每仓分支和预演结果，解决冲突或本地改动后重新预演。

```bash
./tools/hep-lab-repos status
mkdir -p .tmp/work
./tools/hep-lab-repos pull --dry-run --json > .tmp/work/pull.json
./tools/hep-lab-repos pull --from-preview .tmp/work/pull.json
./tools/hep-lab workspace diff
./tools/hep-lab workspace sync
./tools/hep-lab workspace verify --fast
```

`sync` 记录本机实际来源和研发上下文。要改变共同基线，先核对各子仓提交和环境摘要，再更新版本锁。推送后用 `./tools/hep-lab-repos status --check` 比对工作树、HEAD 和远端目标分支。

- 服务状态用 `./tools/hep-lab platform platform status` 检查。默认平台入口为 `http://127.0.0.1:18120/hep/`。
- 改动检查用 `./tools/hep-lab check --changed`，环境冒烟用 `./tools/hep-lab workspace test smoke`。按功能选取[回归与验收](tests/README.md)。
- 从旧布局迁移先备份并停写，运行 `./tools/hep-lab workspace migrate-layout --dry-run`。检查挂载、工作树和目标冲突，清除阻塞后再用 `--apply`。按 `.hep/state/migrations/` 中的逐项回执核对结果，回退时停写并逆序恢复，再同步和验证。
- 回收临时文件先用 `./tools/hep-lab gc --tmp --dry-run`，核对归属后用 `--apply`。发布制品和 Docker 资源分别用 `./tools/hep-lab gc`、`./tools/hep-lab platform gc` 预览。迁移打包机的 APT 缓存可用 `./tools/hep-lab image-cache export --arch amd64` 和 `import --arch amd64 --directory <备份目录>`。

## 离线交付

数据仓 `config/deployment.yaml` 选择环境。用 `./tools/hep-lab package --environment <环境> --dry-run` 预览准备步骤。开发工作区含两个插件源码仓，平台介质使用冻结的插件发布包，按介质合同安装控制、程序、数据、管理 HOME 和业务仓快照。独立包只交付指定智能体的运行所需内容。

正式候选需要与程序提交一致的恢复演练报告及 `--plugin-publications` 指定的插件索引、包和测试原件。平台安装在 `~/hep-lab`，新装独立智能体位于 `~/standalone/<agent-id>`。安装、单仓更新与回退见[离线安装说明](https://github.com/wr5912/harness-engineering-platform/blob/feat/PLATFORM-quasi-production-20261122/docs/platform-design/23_离线一键打包与安装.md)。

正式签发用 `./tools/hep-lab release` 复核[同一候选的 01–12 旅程证据](tests/README.md#0112-核心用户旅程)。分支推送和日常运行验证各自记录。
