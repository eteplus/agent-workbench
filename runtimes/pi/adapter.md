# Pi 适配说明

本文件说明 `packages/pi` 扩展与 `packages/workflow` 核心引擎在 Pi + Herdr 本地环境中的交互约定。

## 1. 项目配置（`.agents/workflow/project.json`）

通过 `/workflow:setup` 创建和编辑：

| 字段 | 说明 |
| --- | --- |
| `flowTemplate` | `code-review`（默认）或 `research-code-review` |
| `workspaceMode` | `shared`（默认，直接在仓库目录工作）或 `worktree`（在 `.agents/workflow/worktrees/<taskId>` 创建独立工作树与 `workflow/<taskId>` 分支） |
| `allowedPaths` | 允许修改的仓库内相对路径列表；`[]` 表示仓库内所有普通业务文件（不含 `.git`、`.pi`、`.agents`） |
| `checks` | 固定检查命令字典，每项包含非空 `argv` 及可选 `timeoutMs` / `graceMs`；留空 `{}` 表示跳过 |
| `agents` | 至少配置 `implementer` 和 `reviewer`（`provider`、`model`、`thinking`、`family`，可选 `expectedResponseModel`；按需加 `researcher`、`tester`） |
| `artifactRetention` | `compact`（默认，终态清理基线文件块与历史补丁）或 `audit`（保留全部证据） |
| `policy` | `requireCrossFamilyReview`（默认 `false`）、`maxReworks`（默认 `2`）、`contextTokens`（默认 `160000`）、`toolChars`（默认 `32000`）、`verificationBaseline`（`requiredChecks` 与 `reviewRequirement`）、`delivery`（`action` 默认 `local_only`，可选 `git_commit` / `git_push`）等 |

当 `policy.requireCrossFamilyReview: true` 时，`implementer` 与 `reviewer` 必须使用不同模型家族；运行时 `workflow_main_review` 和交付检查都会拒绝用主会话审查替代独立审查。

## 2. 日常流程与工具

- **主会话专用工具**：`workflow_dispatch`、`workflow_rework`、`workflow_resume`、`workflow_nudge`、`workflow_scope`、`workflow_decision`、`workflow_checkpoint`、`workflow_main_review`、`workflow_finalize`、`workflow_stop`。其中 `workflow_decision` 除 yes/no 确认外支持 `options`/`recommendedOption` 做选项式拍板（末位固定附带「其他」自由输入）；保存的状态 `confirmed`/`answered` 为已决，`proposed`（未作答）/`rejected`（被否决）为未决并阻塞派发与交付。
- **子代理工具**：`workflow_finish`（`implementer` 结束时自动保存允许范围内的本次改动记录；`researcher` / `tester` 支持与 `implementer` 并行派发）。
- **共享工具**：`workflow_repo_status`、`workflow_initial_read`、`workflow_diff`，以及仅开放给 `main / implementer / tester` 的 `workflow_check`。
- **斜杠命令**：`/workflow`、`/workflow:setup`、`/workflow:status`、`/workflow:approve`、`/workflow:authorize`、`/workflow:revalidate`、`/workflow:handoff`、`/workflow:adopt`、`/workflow:replace`、`/workflow:cleanup`、`/workflow:usage`、`/workflow:compact`、`/workflow:sync`、`/workflow:leave`、`/workflow:doctor`。
- **自动交付与 Worktree 回收**：`workflow_finalize` 按 `policy.delivery` 执行。`git_commit` 仅暂存并提交当前任务范围内的本次改动，若共享工作区存在无关暂存或基线脏重叠会拒绝提交；`git_push` 拦截受保护分支且永不使用 `--force` 或 `git reset`，推送失败保留本地提交并返回 `push_failed`，修复后可重新推送（不会重复提交）。终态若工作区干净会自动移除 `worktree`（保留 `workflow/<taskId>` 分支提交），若仍有未提交改动则保留目录防丢失。

## 3. 权限与本地开发定位

本工作台面向本地个人开发环境：
- `read`、`grep`、`find`、`ls`、`bash`、`codemode` 对所有角色默认放开；
- 仅对 `write` 和 `edit` 做轻量的角色分工防误改保护：主会话只改计划、决定、任务单和项目记忆；实施角色只在允许范围内改代码；审查与调研只写本轮报告；任何角色都不能直接编辑 `state.db`、`task.json` 或 `evidence/`。

## 4. 状态持久化与异常恢复

- **单一数据库存储**：所有任务状态保存在任务目录的 `state.db`（SQLite WAL），状态字段发生变化的事务提交后自动刷出只读 `task.json`（观测游标、历史追加等高频辅助数据不写镜像），主会话通过监听 `task.json` 变化加轮询同步通知。
- **派发超时自动对账与补救**：
  - 在发指令前出错，自动关闭本次新建的空窗口并把派发记为已取消，不会卡死任务；
  - 在发指令阶段超时或出错，自动检查子会话日志里的送达标记（覆盖 `dispatch`、`rework`、`resume`、`revalidation` 全部类型）：找到标记则确认为已发送；没找到标记且子代理进程已退出，则自动撤销该空轮次、释放写权限并回退返修次数；仅当子代理仍存活且未见标记时，才交由你在 `/workflow` 菜单中核对处理。
- **固定检查崩溃自动解锁**：检查表记录主进程号和子进程组号；若宿主意外退出导致检查残留，下次进入检查或核验时会自动探测两者是否均已退出，确认退出后自动标为中途崩溃并解锁。若仍有子进程组存活，可通过 `packages/cli/src/index.ts check resolve <任务目录>` 在核查后解锁。
- **两阶段会话交接**：`/workflow:handoff` 先记录交接中标记，等新主会话真正接管后再把旧会话标为退役；取消或失败时自动回滚，原会话不受影响。

## 5. 命令行工具（`packages/cli/src/index.ts`）

```bash
"$AGENT_WORKBENCH_ROOT/node_modules/.bin/vpx" "$AGENT_WORKBENCH_ROOT/packages/cli/src/index.ts" doctor --cwd /path/to/repo
"$AGENT_WORKBENCH_ROOT/node_modules/.bin/vpx" "$AGENT_WORKBENCH_ROOT/packages/cli/src/index.ts" gate technical /path/to/taskDir
"$AGENT_WORKBENCH_ROOT/node_modules/.bin/vpx" "$AGENT_WORKBENCH_ROOT/packages/cli/src/index.ts" cleanup /path/to/taskDir --artifacts
"$AGENT_WORKBENCH_ROOT/node_modules/.bin/vpx" "$AGENT_WORKBENCH_ROOT/packages/cli/src/index.ts" check resolve /path/to/taskDir
```
