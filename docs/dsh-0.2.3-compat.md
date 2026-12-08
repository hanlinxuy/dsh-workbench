# DSH 0.2.3 兼容准备（0.2.12）

0.2.12 只改宿主兼容范围：`peerDependencies['@deepseek-ai/dsh']` 从 `>=0.2.2-rc.1 <0.2.3-0` 放宽为 `>=0.2.2-rc.1 <0.2.4-0`。组件和默认开关都不变：Browser、Desktop、Git 保持默认开启，Provider Gateway 与 ChatGPT 保持默认关闭。

DSH 0.2.3 自带的 CUA、Forge、browser-use、IM 与 Workbench 组件有功能重叠，但这里不做删减。内网场景需要的能力只有 Workbench 提供，包括 Git 外发白名单与 MR 合并门禁、站点卡片与 Cookie 隔离。

## 证据

| 层级 | 内容 | 结果 |
| --- | --- | --- |
| L0 | `pnpm test` / `pnpm check` | 通过 |
| Loader | 在 `dsh-v0.2.3-alpha.4` 源码上运行 `dev/compat/check-dsh-loader.ts`（`evaluatePluginCompatibility`、`loadProfileDirectory`、`createRuntimeResolution`） | core 与 suite 均 PASS，无 skipped bundle、无 bundlePlugin 告警 |
| 真机加载 | Windows，解包运行的 0.2.3-alpha.4 Desktop 自带 CLI，隔离 `DSH_HOME`，执行 `dsh plugin --profile headless add <suite.tgz>` | 安装成功并已登记为 bundle；Chief、Browser、Desktop、Git 均启用并激活；`workbench-settings` 依赖 `connection` / `sessionController`，在 headless 下保持 pending，属预期 |
| L1 | 真实模型回合 | 待补：headless profile 无法复用 Desktop 的账号登录，需要 API key 或在 web profile 中登录 |

## 通过 CLI 安装时的构建授权

0.2.3 使用 pnpm 11，默认拦截依赖的安装脚本。套装依赖的 `agent-browser` 和 `agent-desktop` 需要在安装时下载固定版本的二进制，首次 `dsh plugin add` 会以 `ERR_PNPM_IGNORED_BUILDS` 失败。

- Desktop 插件页会提供"允许这些脚本并重试"。
- 用 CLI 安装时，先在 profile 的 `pnpm-workspace.yaml` 中加入以下内容，再安装：

```yaml
allowBuilds:
  agent-browser: true
  agent-desktop: true
```

不要先用裸 `pnpm add` 安装。否则依赖已写入 `package.json`，之后的 `dsh plugin add` 不再把套装登记为 bundle。

## 复跑

```sh
cd <deepseek-harness checkout at dsh-v0.2.3-alpha.4 or later>
pnpm exec tsx <dsh-workbench>/dev/compat/check-dsh-loader.ts . <dsh-workbench>
```

0.2.3 出 RC 后，在 RC tag 上重跑一遍。
