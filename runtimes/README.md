# 运行环境与工具适配

本目录说明工作流如何在本地 Pi + Herdr 环境中运行。详细实现与命令见 [Pi 适配说明](pi/adapter.md)。

## 1. 入口与运行边界

- 主会话运行在 Herdr 管理的终端窗口中，通过加载 `packages/pi/src/index.ts` 提供 `/workflow` 命令族。
- 未激活任务时，普通聊天不受扩展干扰；激活任务后按角色开放对应工作流工具，并在 `write` / `edit` 时提醒和拦截越界修改。
- 读文件、搜索和 `bash` / `codemode` 在本地开发环境下默认对所有角色开放，避免过度限制日常排查效率。

## 专项技能

- 专项技能（如 `ui-impl`）按需安装并在任务单的 `Skills` 中显式声明，不覆盖用户授权与项目规则。

## 3. 子代理生命周期与清理

- 每次派发新角色时由程序创建专用子窗口并等待子会话登记，确认 Herdr 窗口、代理名和会话路径一致后才发任务指令。
- 返修与复审复用原会话，建立新的 Run ID；原会话不可用时可由用户通过 `/workflow:replace` 明确允许下次派发改用新会话。
- 成功交付或明确终止后，程序只关闭本任务创建且归属核对一致的子窗口（或未绑定任何轮次的空窗口），绝不触碰主会话或其他任务的窗口。
- 人工排障可通过统一命令行入口执行：

```bash
"$AGENT_WORKBENCH_ROOT/node_modules/.bin/vpx" "$AGENT_WORKBENCH_ROOT/packages/cli/src/index.ts" doctor
"$AGENT_WORKBENCH_ROOT/node_modules/.bin/vpx" "$AGENT_WORKBENCH_ROOT/packages/cli/src/index.ts" gate final /absolute/path/to/task-dir
"$AGENT_WORKBENCH_ROOT/node_modules/.bin/vpx" "$AGENT_WORKBENCH_ROOT/packages/cli/src/index.ts" cleanup /absolute/path/to/task-dir --artifacts
```
