# Agent Workbench

面向本地个人开发环境的多代理工作流工作台。Pi 担任主会话（Main），负责理解目标、确认范围、派发任务、核对结果并与你完成验收；需要独立上下文的实施与审查，由主会话通过 Herdr 交给 Pi 子代理执行。

> **项目状态**：仍在持续打磨，主要适配个人本地工具链。核心模块和 Pi 扩展已完成自动化测试，真实 `Main -> Herdr -> Pi` 完整流程与费用对照仍需在实际开发任务中进一步验证。

## 架构

```text
Pi 主会话 /workflow：确认目标、澄清、计划、派发、验收
                       │
                       ▼
              Herdr：管理独立子窗口与 Pi 子代理
                       │
          ┌────────────┼────────────┐
          ▼            ▼            ▼
       按需调研       独立实施      独立审查 / 按需测试
      Research      Implement      Review / Test
          └────────────┼────────────┘
                       ▼
        主会话核对检查 → 审查通过 → 用户批准 → 清理子窗口
                       │
        state.db（SQLite 事务状态）+ 只读 task.json 快照
```

- **核心规范（`core/`）**：定义任务分级、角色分工、权限约定、任务单和验收标准。角色说明见[核心索引](core/README.md#术语)。
- **核心引擎（`packages/workflow`）**：按 `base -> git/herdr -> domain -> ports -> store -> adapters -> services -> view` 分层；用 Node 24 内置 `node:sqlite`（WAL 模式，9 张规范化表）保存任务状态，事务提交后自动刷新只读 `task.json` 与 `.notify` 通知信号。支持并行只读角色（`researcher` / `tester`）、可选 `git worktree` 任务隔离（`workspaceMode: 'worktree'`）以及按交付前检查条件自动提交/推送的策略（`policy.delivery`，默认 `local_only`）。
- **Pi 扩展（`packages/pi`）**：提供 `/workflow` 命令族、结构化工作流工具和会话绑定。普通聊天不受任何限制；激活任务后，本地开发场景下读文件、搜索和执行命令对所有角色开放，仅对 `write` / `edit` 做轻量的角色分工防误改拦截。
- **命令行工具（`packages/cli`）**：统一为一个入口 `packages/cli/src/index.ts`，提供 `doctor`、`gate`、`cleanup`、`check`、`install-global`、`run-pi` 六个薄子命令，全部直接调用核心引擎。

## 环境与依赖

| 类别           | 依赖                  | 说明                                                                  |
| -------------- | --------------------- | --------------------------------------------------------------------- |
| 主会话与子代理 | Pi Coding Agent       | 主会话和子代理均由 Pi 运行                                            |
| 窗口与进程管理 | Herdr                 | 管理专用子窗口与子代理启动，主会话需运行在 Herdr 管理的终端窗口中     |
| 运行环境       | Node.js 24+、pnpm 12+ | 使用 Node 24 原生 TypeScript 运行与内置 `node:sqlite`，不需要预先构建 |
| 开发检查       | Vite+                 | 用于格式化、代码检查、类型检查与运行测试                              |

## 快速开始

### 1. 安装依赖

```bash
export AGENT_WORKBENCH_ROOT="$HOME/Workspace/agent-workbench"
cd "$AGENT_WORKBENCH_ROOT"
pnpm install --frozen-lockfile --ignore-scripts
```

### 2. 安装 Pi 扩展

```bash
"$AGENT_WORKBENCH_ROOT/scripts/install-global.sh"
```

该脚本会调用 `packages/cli/src/index.ts install-global` 把扩展路径写入 `~/.pi/agent/settings.json`（修改前自动留备份）；加 `--uninstall` 可移除。临时加载也可以用：

```bash
pi -e "$AGENT_WORKBENCH_ROOT/packages/pi/src/index.ts"
```

### 3. 在目标项目配置并启动任务

首次在项目中使用，先确保 `.agents/workflow/` 已被 Git 忽略，然后输入：

```text
/workflow:setup
```

保存该项目的角色模型偏好、默认允许路径和固定检查命令。之后输入：

```text
/workflow <任务目标>
```

1. 确认目标、允许修改范围和本地已有改动保护后，程序创建任务目录、初始化 `state.db`、导出只读 `task.json`，并保存开工前的文件快照。
2. 主会话完善计划后调用 `workflow_dispatch` 派实施角色；实施完成后调用 `workflow_diff` 查看本次任务的新增改动。
3. 低风险改动且未开启强制跨模型家族审查时，主会话可直接用 `workflow_main_review` 审查；其余派独立 `reviewer`。审查要求修改时用 `workflow_rework` 交回原实施会话，中断或代码被改时用 `workflow_resume` 继续原实施会话。
4. 检查与审查通过后，由你核对差异并执行 `/workflow:approve` 批准当前版本，主会话再调用 `workflow_finalize` 完成交付、关闭本任务创建的子窗口并清理中间产物。

## 任务目录与工作区结构

任务目录位于目标项目的 `.agents/workflow/tasks/<任务编号>/`（开启 `workspaceMode: 'worktree'` 时，隔离工作区位于 `.agents/workflow/worktrees/<任务编号>/`，对应分支为 `workflow/<任务编号>`）：

| 路径                                         | 用途                                                                                |
| -------------------------------------------- | ----------------------------------------------------------------------------------- |
| `state.db`                                   | 唯一的任务状态库（SQLite WAL 事务存储，保存轮次、派发、批准、决定、会话与检查记录） |
| `task.json`                                  | 状态变更事务提交后自动刷新的只读快照，供查看和触发主会话通知同步                    |
| `plan.md`、`decisions.md`、`overview.md`     | 计划、决定记录和摘要文档                                                            |
| `<角色>-contract.md`、`report-<操作编号>.md` | 各角色任务单与每轮执行报告                                                          |
| `evidence/`                                  | 开工前的文件快照、本次改动补丁、固定检查日志、请求观测、用量快照与超长输出日志      |

## 文档与代码导航

| 路径                                           | 职责                                                        |
| ---------------------------------------------- | ----------------------------------------------------------- |
| [核心索引](core/README.md)                     | 核心文档分工、术语与语言约定                                |
| [工作流程](core/workflow.md)                   | 主会话与子代理完整协作步骤                                  |
| [任务分级](core/task-classification.md)        | L0/L1/L2 分级与审查选择                                     |
| [模型设置](core/model-routing.md)              | 角色模型偏好、跨家族核验与费用说明                          |
| [权限约定](core/permissions.md)                | 角色分工、写文件防呆与外部操作授权                          |
| [任务单规范](core/task-contract.md)            | 任务单与报告格式要求                                        |
| [检查与验收](core/acceptance.md)               | 固定检查、差异分类、审查与批准规则                          |
| [项目记忆](core/project-memory.md)             | 跨任务项目记忆维护规则                                      |
| [运行环境](runtimes/README.md)                 | Herdr 与 Pi 运行契约概览                                    |
| [Pi 适配说明](runtimes/pi/adapter.md)          | Pi 命令、工具、异常恢复与诊断详情                           |
| [核心引擎入口](packages/workflow/src/index.ts) | 统一对外导出的领域规则、存储与业务服务                      |
| [Pi 扩展入口](packages/pi/src/index.ts)        | Pi 斜杠命令、工作流工具与事件钩子                           |
| [统一命令行入口](packages/cli/src/index.ts)    | `doctor / gate / cleanup / check / install-global / run-pi` |
