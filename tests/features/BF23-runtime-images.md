# BF23 Runtime 镜像登记、默认与清理

第 21 章已关联 IN02、IN09、DL02、DL06、MI03、MI07。本项目补充关联 IN05、IN06、EN23。插件目录节点为 C01、H07、H08。

## 从哪里进入

准备隔离注册的标准镜像、运行时依赖和待验收候选版本。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test image --report .hep/evidence/bf23.json
```

## 验证步骤

检查镜像构建及回读，安装专用实例验证实际依赖和挂载的 SDK 版本。旅程 02 或 11 需要时核对当前镜像正在被使用。通过登记入口比较托管与独立运行的适用标签。预览清理时核对默认镜像和当前实例引用的保护原因。

用 `harness-engineering-platform/packages/tooling/hep-deploy/platform-support/hep deploy runtime-image-readiness --data-root <数据根>` 核对实际默认 Image ID。镜像缺失、Docker 无法访问及本机架构不符分别有明确回执，探针全程只读。测试见 [镜像预检回归](https://github.com/wr5912/harness-engineering-platform/blob/feat/PLATFORM-quasi-production-20261122/packages/tooling/hep-deploy/test/runtime-image.test.mjs)。

## 通过判据

镜像标识、依赖身份及实例加载回执可追溯。SDK 文件挂载身份与镜像打包依赖分别可检查。

## 对应旅程检查点

- **01** `process-recovery`。
- **02** `image-and-assistant`。
- **03** `instance-lifecycle`。
- **10** `hosted-delivery`、`standalone-offline`。
- **11** `lifecycle-and-sessions`、`offline-component-updates`、`recover-and-offline-image`。
- **12** `full-regression-and-redelivery`。

检查点用于定位进一步的真实旅程证据。执行与交接见 [核心旅程](../README.md#0112-核心用户旅程)，用例关联见 [编号映射](index.json)。

## 限制与清理

清理仅此次创建且未复用的镜像和容器，保留可复核摘要。
