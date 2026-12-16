# 已有方案清单

按当前源码核对可用入口。尚在迁移的能力以已有实现和实际配置为准。

| 需求 | 优先复用 |
| --- | --- |
| CLI 参数 | TypeScript 使用 `node:util.parseArgs`，Python 使用 `argparse` |
| 配置与 Schema | `platform/env` 的 Zod schema，DSH 插件边界使用锁定版公开 Schema |
| YAML | `yaml` 的结构化解析与编辑，DSH Patch 使用原生 Loader 方言 |
| 重试、超时与熔断 | 已有调用方超时和取消约定，新增需要策略组合时采用 cockatiel |
| 数据库和迁移 | `packages/tooling/hep-deploy/platform-support/store`，沿用现有 PostgreSQL、Kysely 和迁移入口 |
| 打包和依赖图 | esbuild、现有制品清单，模块边界交给 dependency-cruiser |
| 路径、环境与版本锁 | `platform/paths.mts`、`platform/env`、工作区来源锁与 `platform/dsh` 的锁定版本读取 |
| 日志与凭据 | 现有 `packages/tooling/hep-deploy/platform-support/plugin/src/redact.ts` 与域内受管 `_FILE` 引用 |
| 测试 | `tests/support`、node:test、pytest 和 `tools/hep-lab test` |
| 后台任务 | 平台 `background()`，沿实际模块日志和失败回执查看 |
| 进程监督与容器 | systemd，既有 Compose 封装、静态模板和隔离环境 |

浏览器、容器、原生 Session 与外部调用的成功必须沿对应入口核对。代码结构与工具输出先作为审查证据，再决定是否需要实测。
