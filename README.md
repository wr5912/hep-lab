# hep-lab

在同一台开发机上准备七个独立 Git 工作树，启动 Harness 工程平台，验证改动并生成离线交付包。仓库分工见 [研发指引](AGENTS.md)。跨仓评审见[七仓审查原则](REVIEW.md)，编写或修改说明先核对[保留与退役条件](REVIEW.md#文档保留与退役)。

## 开发环境

在 Linux x64 或 ARM64 上准备 Bash、Git、tar、gzip、摘要工具和任一下载工具（curl、wget 或 Python 3）。入口复用兼容的 Node.js 和 Python，缺失时下载到 `.hep/toolchain/`。首次安装检查器依赖前，准备程序仓 [DSH 来源锁](harness-engineering-platform/packages/runtime/hep-business-runtime/adapter/source.lock.json) 中 `package_manager` 指定的 pnpm 版本。平台服务还需要[程序仓所列依赖](https://github.com/wr5912/harness-engineering-platform/blob/main/README.md)。

```bash
git clone --branch main https://github.com/wr5912/hep-lab.git
cd hep-lab
./tools/hep-lab workspace init
source ./tools/hep-env.sh --inherit
pnpm --dir harness-engineering-platform/scripts/check install --frozen-lockfile
./tools/hep-lab workspace verify --fast
./tools/hep-lab workspace doctor
```

`init` 按[来源清单](.hep/sources.json)和[版本锁](.hep/workspace.lock.yaml)准备缺少的子仓，保留已有工作树。新终端先加载环境。下载需要代理时用 `source ./tools/hep-env.sh --proxy http://127.0.0.1:7897`，用 `source ./tools/hep-env.sh` 关闭。使用程序仓的引导脚本时以 `--ref main` 选择同一控制仓分支。

```text
hep-lab/
├── .agents/skills/                     # 共享研发方法
├── .hep/                               # 来源、版本锁和工作区管理文件
├── .tmp/                               # 本机缓存和临时工作文件
├── harness-engineering-platform/        # 程序、宿主适配器、工具与平台测试
├── harness-engineering-platform-data/   # 环境配置、MCP 分组与当前编排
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

跨仓查阅用 `./tools/hep-lab-repos reference --ref <控制仓版本>`。加 `--fetch` 只从登记远端补取缺少的提交，保留分支和工作树。使用 `git -C <子仓> show <锁定提交>:<文件>` 读取对应内容。

`sync` 记录本机实际来源和研发上下文。要改变共同基线，先核对各子仓提交和环境摘要，再更新版本锁。推送后用 `./tools/hep-lab-repos status --check` 比对工作树、HEAD 和远端目标分支。

- 服务状态用 `./tools/hep-lab platform platform status` 检查。默认平台入口为 `http://127.0.0.1:18120/hep/`。
- `workspace verify --fast` 核对来源、实体布局及插件来源。完整 `workspace verify` 一并运行适用的仓库规则、业务资产、程序治理和冻结编排检查。报告列出执行范围和跳过原因。旧布局的只读核验使用 `--historical`。按[测试入口](tests/README.md)选取回归。
- 旧工作区单独归档。新开发工作区按七仓来源从空目录初始化，现有平台按同代际安装合同更新与回退。
- `./tools/hep-lab gc` 默认预览发布制品回收，发布摘要随验收和签发回执留存。用 `--tmp` 选择临时文件，`--docker` 选择工作区的容器、镜像、卷和网络，`--runtime-images` 选择共享 Runtime 镜像。核对预览后用同一范围加 `--apply` 执行。
- 用 `./tools/hep-lab gc --operations` 核对验收暂存及未登记的运维目录。用 `--build-cache` 预览本地默认构建器中闲置满七天且无保留依赖的私有构建层。已核定退役的层可用完整 `--cache-id` 指定。缓存挂载、共享镜像层及无容器挂载的独立构建器状态卷单独列入保留项。
- 迁移打包机的 APT 缓存可用 `./tools/hep-lab image-cache export --arch amd64` 和 `import --arch amd64 --directory <备份目录>`。

## 插件签发

平台和业务插件仓各自用 `plugins-vX.Y.Z` 签发源码。维护者给通过 `verify / build` 并已合入目标分支的提交创建 SSH 签名附注标签，成功推送即完成签发。仓库规则限制标签创建者并禁止移动和删除。受信任的签名公钥由控制仓登记。

从 hep-lab 根目录创建签名标签并推送。签发入口核对已登记公钥和主线归档检查，仅推送通过核验的标签对象。以下以平台插件为例。

```bash
git -C dsh-platform-plugins -c gpg.format=ssh -c user.signingkey=<签名密钥路径> tag -s plugins-v1.2.0 \
  -m repository=wr5912/dsh-platform-plugins <合入提交>
./tools/hep-lab plugin publish-tag platform plugins-v1.2.0
```

七仓首次选用时验证签名与合入记录，制包并通过离线装载检查后才更新工作区锁。业务插件仓的 `.github/platform-plugin-tag.json` 锁定测试用的平台标签及 Git 标签对象。仅更新业务版本时可省略 `--platform-tag`。

升级业务插件依赖的平台版本时，运行 `./tools/hep-lab plugin platform-dependency <平台签名标签>`。将验签后生成的 JSON 写入业务插件仓的版本锁。PR 的 `verify / build` 用该平台版本的实际归档完成兼容验证，合入后再给业务仓签发版本。

签名标签登记后，运行 `./tools/hep-lab plugin sync-business <智能体 ID>`，从正式归档同步业务插件及 SHA-256 清单。派生文件使用控制仓锁定摘要的业务生成入口，从同一归档生成。业务 PR、完整工作区检查、正式构建和签发预检使用同一份消费规则。

```bash
./tools/hep-lab lock --platform-tag plugins-v1.0.0 --business-tag plugins-v1.0.0 --output .hep/evidence/<交接目录>
```

首次制包会读 GitHub 的合入检查记录。公开 API 达到请求上限时，复用已有 GitHub 登录所提供的 `GH_TOKEN`。后续打包及恢复可全程离线。

默认原件保存在 `.hep/state/plugin-originals/`。留存交接目录，损坏或迁移工作区时用 `lock --plugin-originals <交接目录>` 从锁恢复。正式候选可显式使用 `--plugin-publications <交接目录>`。已签发的两份历史 Release 和原件供回读。

## 标准 Runtime 原件

工作区锁将 Image ID、构建指纹及原件摘要绑定到一个环境和架构。在隔离 Docker 环境运行 `runtime build --environment <环境> --directory <新目录>`。构建机需要使用宿主网络时加 `--build-network host`。在空白 Docker 环境运行 `lock --runtime-bundle <新目录> --environment <环境>`，完成归档恢复、断网检查和显式登记。普通 Git 来源更新沿用已登记的镜像。

用 `runtime export --directory <交接目录>` 导出同字节归档与构建回执，其他打包机执行 `runtime import --directory <交接目录> --load` 验证并恢复。平台和联合候选从该原件出包，独立导出现场则使用已安装平台登记的原件。

## 离线交付

数据仓 `config/deployment.yaml` 选择环境。用 `./tools/hep-lab package --environment <环境> --dry-run` 预览准备步骤。平台介质恢复受管工作树和冻结插件制品。业务快照保留锁定提交与当前资产声明所需的固定依赖。独立包交付指定智能体的运行资产。

在七仓干净检出中执行 `./tools/hep-lab package --release-candidate --environment <环境> --kind all --agent <智能体> --target-platform-url <地址> --auto --json`，核对实际输入并生成两份同批介质及签发预检。将 `--auto` 换成 `--preflight` 可只核对输入。失败回执记录批次 ID，使用 `./tools/hep-lab package --resume <批次ID> --json` 复验原件后继续。安装、升级和回退使用部署工具的对应入口。

打包机没有正在运行的目标平台时，使用 `--target-platform-url <目标站点地址>` 为独立包指定 MCP 入口。打包回执记录本次目标，异站凭据在目标环境配置。

用 `./tools/hep-lab platform test resilience --level quick --scenario supervisor-restart` 定位单元和工具配置错误。去掉 `--level quick` 执行对应的完整故障注入。两种定向结果都不能签发。自动打包接收明确指定的报告时先验证原件，失败即停止。不指定时由打包任务直接调度并检查同批验收，失败后可按批次续跑。

工程检查、DSH 原生集成、平台故障注入和安装更新旅程分别核验各自的行为。完整八项中的 `model-429` 还会在同一隔离平台上新建会话，验证原生文件工具、命令、审批和两类终端。`supervisor-restart` 记录进程和 HTTP 恢复耗时。

恢复锁定的 Runtime 后，用 `./tools/hep-lab platform test resilience --release-evidence --report <报告文件>` 执行完整八项。通过后保留报告和同路径加 `.source.json` 的七仓来源回执，两份原件一起用于出包和预检。平台安装在 `~/hep-lab`，新装独立智能体位于 `~/standalone/<agent-id>`。安装、单仓更新与回退见[离线安装说明](https://github.com/wr5912/harness-engineering-platform/blob/main/docs/platform-design/23_离线一键打包与安装.md)。

正式签发用 `./tools/hep-lab release` 复核七份来源及[同一候选的 01–12 旅程证据](tests/README.md#0112-核心用户旅程)。旧批次可用 `--historical --dry-run` 复核。
