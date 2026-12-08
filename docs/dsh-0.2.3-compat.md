# DSH 0.2.3 兼容准备（0.2.12）

0.2.12 只改宿主兼容范围：`peerDependencies['@deepseek-ai/dsh']` 从 `>=0.2.2-rc.1 <0.2.3-0` 放宽为 `>=0.2.2-rc.1 <0.2.4-0`。组件和默认开关都不变：Browser、Desktop、Git 保持默认开启，Provider Gateway 与 ChatGPT 保持默认关闭。

DSH 0.2.3 自带的 CUA、Forge、browser-use、IM 与 Workbench 组件有功能重叠，但这里不做删减。内网场景需要的能力只有 Workbench 提供，包括 Git 外发白名单与 MR 合并门禁、站点卡片与 Cookie 隔离。

## 证据

| 层级 | 内容 | 结果 |
| --- | --- | --- |
| L0 | `pnpm test` / `pnpm check` | 通过 |
| Loader | 在 `dsh-v0.2.3-alpha.4` 源码上运行 `dev/compat/check-dsh-loader.ts`（`evaluatePluginCompatibility`、`loadProfileDirectory`、`createRuntimeResolution`） | core 与 suite 均 PASS，无 skipped bundle、无 bundlePlugin 告警 |
| L1 | Windows 上的 DSH 0.2.3 Desktop：隔离安装、加载套装、完成一轮真实对话 | 待补 |

## 复跑

```sh
cd <deepseek-harness checkout at dsh-v0.2.3-alpha.4 or later>
pnpm exec tsx <dsh-workbench>/dev/compat/check-dsh-loader.ts . <dsh-workbench>
```

0.2.3 出 RC 后，在 RC tag 上重跑一遍。
