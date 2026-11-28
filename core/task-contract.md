# 任务单与交付物

每个通过Herdr交给Pi的子任务都有独立完整的任务单（Contract），由主会话明确目标、允许路径、角色限制与验收标准。

## 1. 任务单规则

- **内嵌通用约束**：Contract 通过 `Role Rules` 字段携带当前角色的权限、工具规范与边界限制；子 Agent 直接读取本 Contract 与目标源码开展工作，并按 Contract 指引参考目标产物模板（`core/templates/`）或专项参考文档（如引用排查时的 `core/references/code-retrieval.md`）。
- 每次新派发子 Agent 时填写 §2 模板字段，不适用的填 `N/A`。Main 须将本任务要求同步更新的文档（如 `AGENTS.md`、`GLOSSARY.md`、`docs/adr/`）一并列入 `Allowed Paths`。
- 先写必须保持的行为和状态约束，再写实施步骤；逐项说明相关对象、成功与失败、操作前后的验证组合，不把未经验证的实现猜测写成强制步骤。
- 派发前对照 `task.json` 的范围、检查和本轮记录核对任务单。子任务可以更小，不得超出总范围或碰禁止路径。「不改公共接口」是行为限制，不等于禁止修改接口所在整个目录。`overview.md` 只是摘要。
- 子 Agent 遇到会实质改变产品行为、公共契约、超出 `Allowed Paths` 边界或工作区存在无关残留文件干扰检查的问题时，停下向 Main 报告证据与建议；模块内局部实现细节由子 Agent 自主完成。

### Skill

- 默认按 Contract 独立执行。确需专项 Skill（如视觉实现的 `ui-impl`）时，在 `Skills` 注明：`逻辑名称 | 绝对 Source Path | REQUIRED 或 OPTIONAL | 调用策略`。
- 调用策略取 `HERDR_EXPLICIT_COMMAND`、`USER_COMMAND`、`RUNTIME_AUTO` 或 `CORE_FALLBACK`（映射见 `runtimes/README.md`）。
- `REQUIRED` Skill 或其必要依赖不可用时，子 Agent 停止依赖它的工作并报 `BLOCKED`；`OPTIONAL` 不可用时记录原因并按常规方式继续。

### 任务文案风格

任务单、分派提示和错误消息面向模型与用户，必须使用直白、平实的中文句子，说清“谁、对什么、做什么、做到什么程度”：

- 不把内部状态名、机器字段名或实现细节直接当作用户可见结论；必须使用字段名时，紧跟一句操作含义。
- 外部动作写成具体行为，例如“提交、推送、向外部系统写入或发布内容”；需要用户授权时说明是哪一类授权。
- 错误消息必须给出下一步恢复动作；不能只给一个让模型猜测含义的数组或状态码。

## 2. 任务单模板

```text
Task ID: <Workflow 唯一任务标识>
Subtask ID: <当前子任务标识，如 implement-1 / review-1>
Run ID / State: <扩展分派时附上的本轮编号和执行记录路径；报告必须携带，不手工复用旧编号>
Agent Role: <Repo Researcher | Web Researcher | Implementer | Primary Reviewer | Tester | Expert>
Task Type: <Research | Plan / Architecture | Implement | Visual Implementation | Review | Test | Debug | Documentation | Issue / Ticket | Mixed>
Output Language: <中文 | English；跟随 Main 任务语言>
Model / Thinking: <请求的Provider / Model / Thinking；实际responseModel与providerThinkingLevel分别记录，未见则unknown>
Skills: <None | 名称 | 绝对 Source Path | REQUIRED/OPTIONAL | 调用策略>
Goal: <一句话说明核心交付目标>
Workspace:
  Repository Root: <仓库根目录绝对路径>
  Base Commit: <任务开始时 git rev-parse HEAD 的完整输出，不用短提交号>
  Allowed Paths: <允许写入的模块/文档绝对路径 + 本子任务产物目录；Reviewer/Researcher 仅限本产物目录>
  Excluded Paths: <禁止触碰的目录或任务前已有的未提交修改；无则 None；已授权重叠文件附 workspace-baseline/ 快照路径>
Context & Plan: <目标与验收限制、决定及原因、当前版本、已知结论、待办、检查风险及证据索引；长材料按需读取，不复制上游全文>
Role Rules:
  - 仅在 Allowed Paths 内写入，保持 Excluded Paths 与无关目录原样；严禁擅自 mv / rm 仓库内无关目录，严禁执行 git add / commit / push / reset / checkout / stash。
  - 读取源码与搜索符号优先使用原生 read（配合 offset/limit 成块读取）与 grep 工具，避免用大量 bash sed/cat 碎片化读文件；未知路径先用文件名检索定位、不猜路径，已读取的未修改片段不重复读取；修改任何文件必须使用 edit / write 工具，严禁使用 python3 / node / sed -i 脚本改写文件。
  - Reviewer 以任务初始快照与当前工作区的差异及改动文件读取为主；在 Pi 中使用 `workflow_diff` 获取经过核对的本次改动补丁，仅在跨文件调用链或边界不明时定点查询 codegraph。
  - Researcher 拿到 Contract 指定问题的路径与行号证据后立即交付，不要扩大无关调用链读取；若接近上下文上限，先整理已有证据并写明未查明项。
  - Implementer 完成修改并跑完必要检查后写好报告，调用 `workflow_finish`；系统会自动保存当前允许范围内的本次改动记录，无需手工填写文件路径清单。
  - Reviewer 发现允许范围内的改动文件在实施完成后又发生变动，先重新调用 `workflow_diff` 审查当前内容；无法确认时用 `status: blocked`、`verdict: human` 登记受阻，workflow_finish 被拒时，先按错误原因修正报告再重试；不要用相同输入反复重试。
  - 发现超出契约的公共接口歧义或环境残留干扰测试时停下报告 Main。
  - 用 `workflow_check` 运行 `task.json` 中预先配置的检查并保留真实退出码；检查后再修改源码时，重跑受影响检查。只读审查者复用同版本日志，不修改源码。
Checks: <检查命令、预期执行的模块/用例与绝对日志路径；只读角色填 Read-only（复用已有同版本日志）>
Acceptance Criteria: <可观察、可验证的完成条件、必须保持的行为约束与验证组合（含必要的文档/ADR 同步项）>
Deliverables: <唯一主报告绝对路径（如 handoff.md，结构参考 core/templates/）及必要日志/截图目录>
```

### 定向修复消息

短返修交原实施会话，每次使用新Run ID。Pi 的 workflow_rework 核验当前有效 rework 和原会话身份后发送任务指令；独立审查任务再由 workflow_dispatch 复用原审查会话复审，Main 审查任务由 Main 重新调用 workflow_diff 并记录新的 workflow_main_review。下列内容用于完善任务单或操作者诊断，不能手写 Run ID 假装任务指令已经发送：

```text
使用新 Run ID（原结果失效），基于原 Contract 执行第 <n>/2 轮定向修复（原边界与 Role Rules 继续有效，严禁用 python3/sed 改写源码）：
Findings:
  - <ID> | <File:Line> | <问题与预期行为；能低成本复现时先保留失败测试，再修复至通过，否则说明原因和替代验证>
Out of Scope: <本轮不处理项及其后续安排，沿用原 Finding ID>
Checks: <停止修改源码后运行受影响单测与必要检查命令 + 新日志路径>
Deliverables: 在 <handoff-fix-<n>.md 绝对路径> 记录本轮修改文件、测试退出码与残余风险。
```

### 定向复审消息

```text
基于原 Contract 执行第 <n>/2 轮只读增量复审（禁止修改代码）：
Targets: <本轮手写/修改的 handoff-fix-<n>.md 绝对路径、改动文件清单与最新检查日志路径>
Unresolved Carryover: <上一轮尚未关闭的 Finding ID 与摘要，无则 None>
Requirements:
  - 核查原阻塞项是否已关闭且未引入回归；历史未关闭项保留原 Finding ID。
  - 使用新的 Run ID / State，在 <review-fix-<n>.md 绝对路径> 分别列出「本轮发现」与「累计未解决项」，并给出结论（APPROVED / CONCERNS / CHANGES REQUESTED）。
```

### 视觉实现补充字段

`Visual Implementation` 在 `Context & Plan` 或末尾追加：

- `Reference`：参考图、设计稿、对标页面或状态规范。
- `Target & Viewport`：目标 URL / Route、宽高与 DPR（保持共享开发服务原样运行）。
- `States`：需覆盖的关键状态、模拟响应或测试数据的构造方式，以及输出到 `screenshots/` 的命名约定。执行者必须加载 `skills/ui-impl/SKILL.md` 并亲自读图核验。

## 3. Workspace 与路径边界

主会话接手时记录完整HEAD、全部已暂存和未暂存差异，以及 `git status --porcelain -uall` 中的未跟踪文件：

- **模块级 `Allowed Paths`**：实施任务按业务模块/目录及需同步更新的文档授权（如 `apps/web/`、`packages/`、`docs/` 及子任务产物目录）；子 Agent 可在授权模块内按需新增或修改辅助文件与单测。
- **既有未提交修改文件与环境残留隔离**：任务开始前已存在的修改或未跟踪文件默认列入 `Excluded Paths` 保持原样；执行中若发现被忽略的历史残留目录干扰测试，子 Agent 报告 Main 由 Main 确认处置，不擅自移走或删除仓库内容。
- **授权重叠快照**：任务开始前已有的未提交修改，只有在用户明确允许保留原内容并精确修改时才纳入范围。Pi 入口在确认界面列出已有修改，保存范围内只读基线到 `evidence/baseline`，Reviewer 用 `workflow_diff` 比较实际增量及相关代码。程序自动维护 `evidence/baseline/` 基线快照。无既有修改的路径可按 Base Commit 比较；无法区分既有与本次改动时不得判定 `PASS`。

## 4. 任务产物与状态

每个 L2 任务使用目标仓库的 `.agents/workflow/tasks/<task-id>/`，先确认已被 Git 忽略；未忽略时由本地操作者按项目规则处理。新任务状态只写 `task.json`，每份报告只有一个负责人。

| 产物                                                   | 负责人           | 创建条件与内容要求                                                                                                         |
| ------------------------------------------------------ | ---------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `task.json`                                            | 程序（通过命令行或扩展维护） | 新任务状态、范围、轮次、批准和用量的唯一来源                                                                               |
| `overview.md`                                          | Main / 程序渲染  | 只保留当前摘要、待办和报告导航，不手抄版本批准或费用（`core/templates/overview.template.md`）                              |
| `decisions.md`                                         | Main             | 存在实质性产品/架构/契约取舍时创建（`core/templates/decisions.template.md`）                                               |
| `plan.md`                                              | Main             | 满足 `core/task-classification.md` §4 条件时创建（无独立模板，结构见 `core/task-classification.md` §4）                    |
| `subtasks/research/research.md`                        | Researcher       | 独立 Research 任务或 L2 按需调研时创建                                                                                     |
| `subtasks/implement/handoff.md`                        | Implementer      | 实现说明、修改文件、检查结果与残余风险（`core/templates/handoff.template.md`）；修复轮写 `handoff-fix-<n>.md`              |
| `subtasks/implement/visual-report.md` + `screenshots/` | Implementer      | `Visual Implementation` 任务创建                                                                                           |
| `subtasks/review/review.md`                            | Reviewer         | Review 覆盖范围、P0/P1/P2 Findings 及结论（无独立模板，按 Contract 要求输出状态块与 Findings）；复审写 `review-fix-<n>.md` |
| `subtasks/test/test-report.md`                         | Tester           | 仅派发了独立 Tester 时创建                                                                                                 |
| `debug-report.md` / `retro.md`                         | 对应角色 / Main  | Debug 诊断任务或触发异常复盘（`core/acceptance.md` §7）时创建                                                              |

- 报告顶部以不超过 10 行的「状态」块概括结论、启动配置（`PI_PROVIDER` / `PI_MODEL` / `PI_REASONING_LEVEL`）、实际响应模型（从响应记录读取，未报告就写未知）和检查结果。
- 发生 `Allowed Paths` 之外的写入或偏离约束的操作时，必须在报告末尾如实披露路径与原因。

### 完成状态

子 Agent 最终状态取 `DONE`、`PARTIAL`、`BLOCKED` 或 `FAILED` 之一，并在最终回复中给出简明结论、实际响应模型（未报告就写未知）与交付文件绝对路径。Main 依据真实代码 Diff、检查日志与截图独立验收（`core/acceptance.md` §6）。

### 本轮结果记录

已加载 Pi 扩展时，子代理通过 `workflow_check`（仅实施与测试角色）和 `workflow_finish` 提交检查与本轮结果；编辑源码统一使用 `edit` / `write` 工具。未加载扩展时，edit/write 规则只是流程约束，不得声称已有工具层强制保护。

每次分派或返工都先建立新轮次，按 `runtimes/pi/adapter.md` 将Run ID附在指令中。报告必须含独立一行 `Run ID: <编号>`；审查报告另含 `Review Verdict: <verdict>`（允许值为 `pass` / `rework` / `fail` / `human`）及理由，`APPROVED` 等可读结论须与该字段一致。

子代理写完报告后调用 `workflow_finish`。它只记录本轮完成并自动保存允许范围内的本次改动记录，不代表检查通过、Main 审查或独立审查通过或用户批准；`status: blocked`、`verdict: human` 只是受阻登记方式，永远不能作为通过依据。主会话不能把 `rework/fail/human` 改成通过。生产修复交回原实施者；独立审查任务再由原审查者定向复审，Main 审查任务由 Main 重新核对当前差异并记录新结论。返修上限与派发恢复细节见 `runtimes/pi/adapter.md`。
