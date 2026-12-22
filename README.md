# hep-lab

七仓开发工作区（控制仓与六个子仓）。仓库职责和协作入口见 [AGENTS.md](AGENTS.md)。统一使用 Node.js `^24.22.3 || >=26.13.1`、Python 3.10+。Linux x64/ARM64 首次执行入口时，缺失或不兼容的解释器会自动下载至本工作区 `.hep/toolchain/`，统一生效并复用缓存，不替换系统解释器；已有兼容版本会直接复用。首次准备需要 Git、Bash、tar/gzip、摘要工具，以及 curl、wget 或已有 Python 3 的下载能力。完整平台的环境要求见[程序仓说明](https://github.com/wr5912/harness-engineering-platform/blob/main/README.md#快速启动)。

`workspace init` 优先通过 Git SSH 克隆，SSH 不可用时提示并尝试原配置来源。终端实时显示运行时下载、仓库传输、检出和上下文同步进度；已有仓库保持当前工作树。进度写入 stderr，stdout 保留 JSON 结果，便于保存和自动化读取。

```sh
git clone https://github.com/wr5912/hep-lab.git
cd hep-lab
tools/hep-lab workspace init
tools/hep-lab workspace diff
tools/hep-lab workspace verify --fast
```

`init` 按 [.hep/sources.json](.hep/sources.json) 的地址和 [workspace.lock.yaml](.hep/workspace.lock.yaml) 的提交准备缺失子仓，复用现有工作树。已有提交与配置不同会在回执中提示。`sync` 记录已登记仓库的实际提交、改动状态和 Skill 来源。已有仓库按来源地址匹配远端，兼容 GitHub SSH 和 HTTPS 地址。

当前工作区的 `business-agents` 通过 GitHub 初始化和拉取。需要连接内网 GitLab 的环境可在来源清单显式登记 `internal_url`，按该环境的来源和锁定提交准备工作区。

网络位置只影响镜像选择。初始化和同步保留开发者配置的 Git 姓名和邮箱。

开发工作区按用途分组，各子仓使用独立 Git 工作树。

```text
hep-lab/
├── .agents/skills/           # 控制仓共享研发 Skill 源码
├── .hep/                     # 控制仓配置、持久状态和运行资料
├── .tmp/                     # 可重建的临时内容
├── tools/                    # 工作区命令、打包和发布
├── tests/                    # 控制仓测试、跨仓套件和核心用户旅程
├── .pytest.ini               # 从根目录运行 pytest 时指定缓存位置
├── AGENTS.md
├── README.md
├── harness-engineering-platform/
├── harness-engineering-platform-data/
├── platform-manager-dsh-home/
├── dsh-platform-plugins/
└── manager-workspace/
    ├── business-agents/
    └── dsh-business-plugins/
```

管理助手从 `manager-workspace/` 开始工作，业务仓库通过来源登记解析。`HARNESS_ASSET_ROOT` 指向工作区根部独立的数据仓库。管理 HOME 的研发覆盖文件是可选的，默认仓库上下文见其版本化的 `README.md`。

### 存储和清理

- 控制仓和程序仓各自维护 `.agents/skills/` 下的研发 Skill。测试说明见 [tests/README.md](tests/README.md)。
- `.hep/` 下的检查配置、钩子、计划、验证记录、`sources.json` 和 `workspace.lock.yaml` 由 Git 管理。忽略的 `state/` 保存运行配置、来源清单和清理回执，`toolchain/` 保存解释器和虚拟环境，`operations/` 保存注册工作树、运维文件及历史资料，`evidence/` 和 `releases/` 保存证据及交付物。
- `.tmp/work/` 用于下载解压、克隆和隔离测试。pytest 缓存写入 `.tmp/cache/pytest/<范围>/`。使用 `tools/hep-lab gc --tmp` 核对目录登记和占用情况，使用 `--apply` 清理符合条件的暂存。`manager-workspace/.tmp/` 由管理任务按归属和保留期管理。
- 每个本地自然日首次运行 `workspace init`、`workspace sync`、`workspace test` 或 `package` 时，按最新修改时间回收超过 7 天的已知工作目录和超过 30 天的 pytest 缓存。自动清理跳过未知名称、链接、Git 工作树及发现占用的目录，回执在 `.hep/state/gc-runs/`。单独执行 `gc` 沿用发布和证据保留策略。

```sh
tools/hep-lab gc --tmp --dry-run
tools/hep-lab gc --tmp --apply
```

### 镜像构建缓存迁移

标准 Runtime 和浏览器工具日常共用 BuildKit 的 APT 缓存。更换打包机或重建 Docker 前，可以把完整的 Debian Bookworm `.deb` 导出到工作区，再在目标机器恢复。

```sh
source ./tools/hep-env.sh --inherit
./tools/hep-lab image-cache export --arch amd64
./tools/hep-lab image-cache import --arch amd64 --directory <备份目录>
```

导出默认在 `.tmp/cache/image-dependencies/apt-bookworm-<arch>/<备份编号>/` 创建新目录。迁移时完整复制该目录，包括 `manifest.json` 和 `packages/`。省略 `--directory` 时，导入使用该架构最近一次完成的本地备份。省略 `--arch` 时使用本机架构。Git 已忽略该缓存目录。若要保留备份，请在清空 `.tmp/` 前把整个目录复制到目标位置。

两台机器都需已有锁定的 Node 基础镜像，并使用 Docker 驱动的 BuildKit 构建器。传输步骤在禁网环境中运行。导入前核对包名、架构和 SHA-256，保留缓存中的同名包。后续安装继续按签名 APT 索引核验包内容，缺失或损坏的包会重新下载。npm、pnpm 和 pip 缓存仍由本机 BuildKit 管理。

### 从旧布局升级

切换控制仓版本前先保存本地改动，移开与新源码同名的旧生成链接或副本。保留旧清单供同步核对。切换后先预演迁移，再执行初始化、同步、测试或打包。

```sh
tools/hep-lab workspace migrate-layout --dry-run
tools/hep-lab workspace migrate-layout --apply
tools/hep-lab workspace sync
tools/hep-lab workspace verify --fast
tools/hep-lab workspace doctor
```

迁移按预检清单在同一文件系统内改名。占用、目标冲突和注册工作树列在 `blockers` 中。独立工作树用 `git worktree move`，嵌套或在用的工作区需先备份并协调服务与挂载。冻结批次、已有新投影的旧文件和待核对归属的历史资料保留原路径，列在 `retained` 中。

每次实际迁移的回执位于 `.hep/state/migrations/layout-<UUID>.jsonl`，记录预检、每项移动结果和文件身份。中断后重新预演。需要回退时先停止相关写入，再按回执逆序核对并恢复路径。

### 下载代理

在当前 Bash 会话中统一选择下载代理，入口会显示启用状态。填写一个 HTTP/HTTPS 代理地址即可供 HTTP、HTTPS 下载及支持 `ALL_PROXY` 的工具共用；本机地址直连。平台与智能体启动时保持直连，代理设置不写入镜像或业务 Harness。SSH 和 Docker daemon 的网络不由这些环境变量接管。

```sh
source ./tools/hep-env.sh --proxy http://127.0.0.1:7897  # 开启下载代理
source ./tools/hep-env.sh                              # 关闭下载代理
./tools/hep-lab-repos pull
```

后续项目命令继承本次选择，不必逐条设置环境变量。使用安装包时，对应入口为程序目录中的 `bin/hep-env.sh`。

```sh
tools/hep-lab workspace sync                 # 更新来源与研发上下文记录
tools/hep-lab workspace verify --fast        # 校验仓库身份、版本锁与目录合同
tools/hep-lab workspace doctor
tools/hep-lab workspace status               # 聚合已登记仓库的分支、提交及改动状态
tools/hep-lab workspace test smoke           # 环境生效、控制仓测试与工作区检查
```

`workspace doctor` 只读盘点登记的 Git 工作树，以及管理工作区的入口标记、业务仓、业务插件仓和可选的 `.tmp/`。管理工作区出现未登记的根级路径时，检查失败并指出路径，包括被 Git 忽略的目录。指定 `--environment <环境>` 可核对该环境的实际打包输入与工作区锁，包括配置引用、Runtime 和业务资产合同摘要。

管理任务中间文件和临时下载件集中在 `manager-workspace/.tmp/`。平台按任务状态到期清理。可用 `packages/tooling/hep-deploy/platform-support/hep data task-files prune --json` 预览，添加 `--apply` 时执行清理。保留期限、升级与灾备见 [ADR-0001](harness-engineering-platform/docs/adr/0001-data-ownership.md#任务文件与研发文件)。

一次查看控制仓及已登记子仓的 Git 路径、远端、分支、当前提交和改动状态。

```sh
./tools/hep-lab-repos status
./tools/hep-lab-repos status --json
./tools/hep-lab-repos status --check
```

不指定子命令时默认执行 `status`，`show` 保留为兼容别名。普通状态查询只读本地 Git 信息，`upstream_commit` 和领先、落后计数来自本地的远端跟踪引用。

推送后用 `status --check` 直接读取各仓远端目标分支的 SHA，并比较规范工作树的 HEAD 和未提交差异。远端查询失败、提交仍有差异、工作树仍有未提交文件时，命令返回非零，并列出原因。检查本身只读，不 fetch、不更新跟踪引用，也不改动工作树。

默认使用来源锁中的控制仓分支和各子仓的配置分支。`--ref` 指定各仓共同目标分支。当前分支必须显式跟踪已登记来源的同名分支。游离快照保持固定，工作树有改动时最多获取远端信息。`--dry-run` 读取远端提交和变动路径，只缓存 Git 对象。同步在快进前复核分支、提交和工作树，遇到历史分叉或本地忽略项冲突时停止。

```sh
tools/hep-lab-repos pull
tools/hep-lab-repos pull --ref feat/PLATFORM-quasi-production-20261122 --dry-run
tools/hep-lab-repos pull --dry-run --json > .tmp/work/repository-pull-preview.json
tools/hep-lab-repos pull --from-preview .tmp/work/repository-pull-preview.json
```

`--from-preview` 仅快进预览中列出的待同步仓库，逐仓复核当前提交、远端来源和目标提交。生成预览时指定了 `--ref`，同步时使用同一个分支参数。

已登记业务插件源码仓时，可使用本机 Git 凭据单独预览和同步。

```sh
tools/hep-lab-repos pull --business-plugins --dry-run --json > .tmp/work/business-plugins-preview.json
tools/hep-lab-repos pull --business-plugins --from-preview .tmp/work/business-plugins-preview.json
```

`.hep/state/manifest.json` 记录来源提交、工作树状态和 Skill 包摘要，`.hep/state/hep-lab.yaml` 供平台入口读取当前工作区信息。首次同步可按旧登记和内容摘要退役曾分发的副本，发现现场改动时保留并报告路径。指定 `--root <目录>` 可核对另一套工作区。


根仓管理工作区入口、来源清单和共享开发 Skill。各子仓是独立 Git 工作树，均由根仓 `.gitignore` 排除。根仓 `git status` 只显示控制文件，联合检查使用 `tools/hep-lab-repos status`。`verify` 校验来源锁、目录合同、工作树身份和索引边界。

统一打包从控制仓发起；环境定义唯一位于数据仓 `config/deployment.yaml`，由程序仓解析。一个命令完成标准镜像准备、运行依赖收集与出包，准备期间可联网，目标机安装不联网：

```sh
mkdir -p .hep/evidence
./tools/hep-lab platform test resilience --json --report "$PWD/.hep/evidence/platform-resilience.json"
./tools/hep-lab package --environment acceptance-amd64 --agent security-operations-expert --kind all \
  --resilience-report .hep/evidence/platform-resilience.json \
  --output .hep/releases/amd64-001
```

`--resilience-report` 需要对应当前程序提交的八场景通过报告，运行演练和打包时程序工作树须保持干净。通过的报告保存在发布目录 `evidence/`，文件摘要写入发布清单。显式 `--accept-risk` 会把放行原因记录在发布清单。`--dry-run` 展示准备步骤和门禁状态。

`--kind platform|agent|all` 选择平台包、独立包或两者。仅指定 `--agent` 时默认为独立包。完整平台资源在目标架构的打包机准备，环境的 `platform.python` 可指定用于打包锁定 Python 依赖的解释器，省略时使用统一环境入口的 Python。`lab` 保留 ARM64 环境，`acceptance-amd64` 用于 AMD64 离线验收。来源锁差异会记录告警，平台包包含当前已保存的工作树。入口统一委托程序仓 `packages/tooling/hep-deploy/platform-support/dsh-deploy`，日志保存在发布目录。

合并打包分别核验并固定平台 Runtime 和独立包的 standalone Runtime。平台使用 `platform.imageArchive`，独立包从 `agent.resourcesDir` 读取已准备的归档。工作区环境锁和正式候选配置快照分别记录两个镜像的 ID 与构建指纹。打包计划只读取现有输入，资源准备阶段执行构建。

完整平台包和独立智能体包统一输出 ZIP64 与 `.zip.sha256`。将 ZIP 和同目录生成的 `install.sh` 放到目标机，执行 `./install.sh --archive <安装包.zip> --host <目标IPv4>`，离线解包、准备依赖并安装。完整平台固定安装在目标账户的 `~/hep-lab`，独立智能体固定安装在 `~/standalone/<agent_id>`；旧独立实例继续从原安装目录维护。入口使用支持 ZIP64 的 unzip 或 bsdtar 提取随包 Node，再由同一 Node.js 程序完成解包。独立包通过包内 `./dsh-dev` 运行，完整平台包另附 pnpm 和 Python。

平台 ZIP 由安装清单登记随包仓库快照和插件发布包，安装材料集中在 `install/`。安装器根据介质的目录合同确定目标数据根。手工解包后执行 `./install/install.sh [安装参数]`。已安装平台可使用 `packages/tooling/hep-deploy/platform-support/dsh-deploy update --component <仓库名> --bundle <更新包.zip>` 分别更新业务仓或数据仓。完整升级、旧目录迁移和单仓更新步骤见[离线一键打包与安装](harness-engineering-platform/docs/platform-design/23_离线一键打包与安装.md)。

平台程序的统一子命令可从同一入口透传：`./tools/hep-lab platform test env-check`、`./tools/hep-lab platform platform status`、`./tools/hep-lab platform deploy --help`。工作区控制仍由本仓 `tools/hep-lab*` 负责，平台仓只维护平台和部署实现。

`./tools/hep-lab lock --sources-only` 按当前来源清单更新各工作树的来源提交。七仓布局同时更新插件来源锁中的路径、URL 和提交。环境、镜像和配置记录随对应的打包批次更新。

`./tools/hep-lab gc` 预览逾期发布制品和测试回执，每个环境保留最近三份已完成发布、锁定和 Run 引用。显式传 `--apply` 执行文件回收，并在 `.hep/state/gc-runs/` 留下文件回执。

`./tools/hep-lab platform gc` 预览当前工作区带标签的过期 Docker 资源，显式传 `--apply` 执行。配置 PostgreSQL 后，两种入口均登记 GC 审计。`./tools/hep-lab platform doctor storage` 按保留类统计文件逻辑容量，使用 `HEP_STORAGE_WARN_BYTES` 或 `--warn-bytes` 设置告警阈值。

端到端验收使用 `tools/hep-lab workspace test journeys --chain --release <发布目录>`，从预备好的平台和独立离线包开始，固定使用 `security-operations-expert` 在私有安装中运行 01 至 12 的代表性主路径。[01～12 核心用户旅程](tests/README.md)

`tools/hep-lab package --release-candidate --environment <环境> --resilience-report <通过的报告.json>` 从与目标环境工作区锁一致的干净工作树构建正式候选。候选记录实际仓库提交、配置、业务资产合同和 Runtime 身份，附同批实体目录扫描、逐仓 `C-SSOT-06` 和数据仓 `C-LFX-01` 原件。实体目录或任一仓的目录门禁失败时停止打包。`C-LFX-01` 失败的候选保留原件供诊断。

启用两个插件来源仓的正式候选还须提供 `--plugin-publications <发布原件目录>`。在 `.hep/sources.json` 登记两个插件仓的 URL、受保护分支与 `pluginPublicationTrust`，其中 `platform` 和 `business` 各自登记 `review`、`publish` 两个独立的 Ed25519 公钥。首次生成七仓锁时，在 `.hep/workspace.lock.yaml` 的 `pluginSources` 中填写 `platform.scope`、`business.scope` 和 `publicPlatformPackages`。`pluginSources.published` 固定选装包的 `name`、`version` 和 `sha256`，并覆盖选装包之间的依赖。

`pluginSources.consumers` 用 `platform`、`management` 和 `business:<agent-id>` 登记各目标直接选装的包名，打包按冻结依赖图补齐依赖。直接选装且在已核验归档中声明 `dsh.bundle.patch` 的包按声明顺序加入原生 DSH Profile。直接选装的库及其他依赖一并离线安装。平台和管理 Profile 仅能选平台域的包，业务可选业务域的包及 `publicPlatformPackages` 中的公开平台包。安装清单保存其对应的公开包范围，安装和启动时核对。平台安装件携带原归档，安装后按摘要保存在数据根的 `.hep/state/artifacts/`。独立包仅携带目标声明及其依赖，签发回读两份 ZIP 内的安装清单和实际归档。

发布原件目录提供 `plugin-publications.json`、按摘要命名的 `<sha256>.tgz` 和 `<sha256>.test-report`。索引的 `schemaVersion` 为 `1`，`packages` 的每项包含 `name` 和两个签名记录 `reviewedBuild`、`publication`。签名记录的 `payload` 是声明原始 JSON 的 Base64，`signature` 是对同一原始字节签名的 Base64。审批记录绑定受保护分支最终提交、通过测试的制品和报告摘要，发布记录绑定审批声明摘要及原制品摘要。打包保留原件，签发时重新核对签名和实际字节。[发布声明字段](tools/plugin-publication.mts)

项目正式发布使用 `tools/hep-lab release --release <候选批次目录> --report <journeys报告.json>`。签发回读候选的目录检查原件，并逐目录核对同批安装的冻结组合。01 至 12 主路径须同批通过，MCP 配置须恢复。普通打包可继续使用当前工作树进行开发验收。

公共回归使用 `tools/hep-lab workspace test core --environment <环境> [--agent <ID>] [--release <发布目录>]`；也可选择 `python`、`node`、`gui`、`browser`、`mock`、`mcp`、`compositions`、`assistant`、`agents`、`image`、`instance`、`harness`、`resilience`、`deploy`、`export` 套件。`deploy` 使用指定发布目录或最新完成的本机架构平台 ZIP，在独立目录离线安装并验证；`mcp` 在同一次私有安装中继续验证托管与独立连接，没有安装包时明确报告阻塞。`node`、`browser`、`core` 可用 `--runtime-image <ImageID或tag>` 选择已有 Runtime。`browser` 在标准 Runtime 内验证原生浏览器工具、登录、操作和中文截图；单独运行 `agents` 时可用 `--agent` 限定对象，`core` 始终验证全部 active 智能体。`--agent` 同时选择 GUI、助手只读验收和独立导出的业务来源；助手写入验收使用唯一命名的 test01 临时文件并还原，未指定时导出网络安全运营专家。报告及完整步骤日志默认写入 `.hep/evidence/`，`--report` 可指定其他磁盘，安装测试也在该报告的证据目录中执行。真实驱动保留会话证据，经产品入口删除自身测试实例。

本地快速回归使用 `tools/hep-lab workspace test unit` 验证平台单元及数据仓组合合同，`tools/hep-lab workspace test voice` 使用本地语音夹具。配置 `HEP_TEST_POSTGRES_IMAGE` 指定本机已有的 PostgreSQL 17 镜像后，`tools/hep-lab workspace test store` 使用临时工作区验证存储迁移、备份及资源归属。`core` 包含 `unit`、`voice`，配置上述镜像时也包含 `store`。

锁文件记录已登记来源、标准镜像 ID 与构建指纹、Runtime 锁摘要及配置文件摘要。工作区锁引用各子仓提交，发布目录另行记录控制仓与各子仓的实际 HEAD，避免提交哈希自引用。生成锁使用 JSON 兼容 YAML，工作区引导不额外安装解析器。发布目录包含 `release.manifest.yaml`、`workspace.lock.yaml`、`config.snapshot.json`、`platform-bundle/`、`agent-bundles/`、`evidence/` 和 `logs/`。配置快照记录来源引用和摘要，原生配置由平台打包器装配。失败记录也保留在该发布目录。全部发布产物本地忽略，不能提交或公开含现场配置的安装包。

开发 Skill 使用 Codex 的 [AGENTS.md 发现规则](https://learn.chatgpt.com/docs/agent-configuration/agents-md)和[原生 Skill 发现规则](https://learn.chatgpt.com/docs/build-skills)。管理助手的运行技能由 DSH HOME 原生发现，不投影到开发工作区。完整平台运行检查和业务效果验收见程序仓 [README.md](https://github.com/wr5912/harness-engineering-platform/blob/main/README.md) 与项目验收矩阵。

工作区工具、原生上下文和技能发现的当前验证范围见[工作区验收](.hep/VALIDATION.md)。
