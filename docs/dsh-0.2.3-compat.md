# DSH 0.2.3 兼容准备（0.2.12）

0.2.12 在放宽宿主兼容范围（`peerDependencies['@deepseek-ai/dsh']` 改为 `>=0.2.2-rc.1 <0.2.4-0`）的基础上，补充了 Windows 真机 `0.2.3-alpha.4` Electron Desktop GUI 实测中发现的两项运行时兼容修复：

1. **工具列举兼容 0.2.3（`cf72e51` / `9a8aa21`）**：DSH 0.2.3 移除了 `ctx.tools.definitions()`，改为 `ctx.tools.getAll(scope)` 与 `toolStep.declarations`。已为 `bundles/settings`、`plugins/browser`（`0.1.7`）与 `dev/plugin-harness/desktop-probe` 增加双版本兼容封装，保留 0.2.2 行为不变。
2. **Windows PowerShell 自动接入避开 HMR 激活事务（`c2de5a2`）**：DSH 0.2.3 通过 `AsyncLocalStorage` 禁止在激活事务内嵌套调用 `ctx.configEditor.edit()`。已将 `workbench-settings` 的初始 `reconcilePowerShell()` 移出激活事务，并在卸载后残留/损坏 `pwsh-managed.json` 时安全恢复。

组件和默认开关均不变：Browser、Desktop、Git 保持默认开启，Provider Gateway 与 ChatGPT 保持默认关闭。

DSH 0.2.3 自带的 CUA、Forge、browser-use、IM 与 Workbench 组件有功能重叠，但这里不做删减。内网场景需要的能力只有 Workbench 提供，包括 Git 外发白名单与 MR 合并门禁、站点卡片与 Cookie 隔离。

## 证据

| 层级 | 内容 | 结果 |
| --- | --- | --- |
| L0 | `pnpm test` / `pnpm check` | 通过 |
| Loader | 在 `dsh-v0.2.3-alpha.4` 源码上运行 `dev/compat/check-dsh-loader.ts`（`evaluatePluginCompatibility`、`loadProfileDirectory`、`createRuntimeResolution`） | core 与 suite 均 PASS，无 skipped bundle、无 bundlePlugin 告警 |
| 真机加载 | Windows，解包运行的 0.2.3-alpha.4 Desktop 自带 CLI，隔离 `DSH_HOME`，执行 `dsh plugin --profile headless add <suite.tgz>` | 安装成功并已登记为 bundle；Chief、Browser、Desktop、Git 均启用并激活；`workbench-settings` 依赖 `connection` / `sessionController`，在 headless 下保持 pending，属预期 |
| L1 | Windows x64，解包运行的 0.2.3-alpha.4 CLI，隔离 `DSH_HOME`，headless profile，`dsh-workbench-suite@0.2.12`，DeepSeek 官方 API key provider（`llm-deepseek-api-key`），执行一轮真实模型回合 | 通过：进程退出码 0，回合 `completed`（约 6s）。结构化 JSONL 事件中出现真实 `tool_call`（`call_00_NsVHhNRuSHWe4wmWugnI8261` → `workbench_desktop` `{"action":"version"}`）和 `tool_result`（completed：`{"ok":true,"command":"version","data":{"os":"windows","target":"x86_64","version":"1.2.0"}}`），证明固定版本的 Windows `agent-desktop` 二进制在 alpha.4 + pnpm 11 `allowBuilds` 下可正常工作 |
| Desktop GUI | Windows x64，隔离启动解包版 `0.2.3-alpha.4` Electron Desktop（独立 `DSH_HOME` 与 `--user-data-dir`，CDP 真实点击与截图） | 通过：① **插件一键安装与 `allowBuilds` 交互**：插件页添加本地 `.tgz` → 弹出 pnpm 11 脚本拦截（`agent-browser@0.41.2` / `agent-desktop@1.2.0`）→ 点击「允许这些脚本并重试」→ 点击「立即启用」热生效；卸载并重装新版时已持久化 `allowBuilds` 不再重复询问；② **组件与环境页**：9 个组件（7 运行中 · 2 已停用 · 0 异常），随包 PowerShell 7.6.6 自动写入 `cordis.patch.yml` 并接入当前 profile；③ **内网连接与凭据 GUI**：`设置 → 内网连接 / 服务凭据 / Workbench 环境` 三页均正常渲染，实测录入工号/密码/MaaS Token/GitLab Token 保存、DOM 零明文脱敏回显、留空二次编辑保留全部 3 项旧密钥、`Page.reload` 后持久恢复；④ **网关联调**：本地 mock SSO + mock OpenAI 端到端实测通过（未授权 `401`、`/v1/models` `200`、上游 `401` 自动重登、`/maas/v1/chat/completions` `200`、超时 `504`）；⑤ **上下文洞察**正常渲染 |

### 未覆盖范围（C-2）

以下场景尚未覆盖，不能视为已通过：

- 真实企业内网环境（真实公司 SSO / 内网 GitLab / 内网 MaaS）：上述网关联调仅基于本地 mock 服务。
- Desktop profile 中的真实模型端到端会话（`chief_project` / `workbench_browser` 在 Desktop 侧的模型回合调用）及安装 `git` 后的 Chief 看板实测（本次 Windows 主机未装 `git`，Chief 看板按预期暴露 `spawn git ENOENT`，`workbench_git` 同样依赖宿主 `git`）。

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
