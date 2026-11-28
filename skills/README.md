# 个人 Skills 源

`skills/` 是个人 Skill 的源码与安装目录。每个 Skill 一个目录和 `SKILL.md`，专项 References / Scripts / Assets 留在该目录；通用流程、权限和验收由 `core/` 持有。

## 本仓库 Skill

```bash
pnpx skills add "$AGENT_WORKBENCH_ROOT/skills" \
  --skill ui-impl --agent pi --global
```

优先用软链接共用源码；复制安装后需要重新同步。修改后核实实际加载来源，同名旧副本按[专项技能说明](../runtimes/README.md#专项技能)处理，不能仅凭名称判断已同步。全局路径调整需另获授权，保留用户自定义。Pi活动会话可用 `/reload` 重载技能，但这不会加载工作流扩展。

Skill 是按需专项能力，Core / Task Contract 是默认路径。调用语法和 Herdr 单行 Contract 派发只维护在 [`../runtimes/README.md`](../runtimes/README.md)；REQUIRED / OPTIONAL 与失败规则以 [`../core/task-contract.md`](../core/task-contract.md) 为准。

## 第三方工程 Skills

本工作流可复用 [mattpocock/skills](https://github.com/mattpocock/skills)。版本、文件头元数据和内部调用关系由原作者维护，安装或升级前检查内容、权限、副作用和依赖。

| Skill                | 用途 / 默认 Runtime                                 | 前置条件与限制                                                                                                                |
| -------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `tdd`                | Pi 实现辅助                                         | 依赖 `codebase-design`，确认实际加载，不假设 Skill Tool 自动转换                                                              |
| `codebase-design`    | Pi 接口设计参考                                     | 无外部议题系统前置条件；可读取或独立委派非交互分析                                                                            |
| `ui-impl`            | 本仓库视觉实现能力                                  | 实际执行 Agent 必须加载；还需真实浏览器、截图及图片理解                                                                       |
| `grilling`           | Main 深度追问；Pi 可按需安装      | 用户交互留在 Main                                                                                                             |
| `grill-with-docs`    | Main 追问流程；Pi 仅条件试用      | 需手动输入命令触发；依赖 `grilling` / `domain-modeling`。Pi 默认示例仅安装独立能力，组合流程 Skill 需另行选择并验证调用与依赖 |
| `domain-modeling`    | Main 领域建模；非交互分析可委派   | 领域取舍和批准由 Main 向用户确认                                                                                              |
| `retro`              | Main 复盘流程；Pi 仅条件试用      | 需手动输入命令触发；依赖 `writing-for-agents`。Pi 默认示例不安装组合流程 Skill，试用前验证调用与依赖                          |
| `writing-for-agents` | Main 的 Agent 文档写作；Pi 可按需安装 | 长期写入需任务授权                                                                                                            |
| `implement`          | 可选 Pi 完整执行流程，默认不安装  | 需手动输入命令触发；仅明确选择且需求文档 / 议题、议题规范、基准提交点和权限兼容时使用                                         |
| `code-review`        | 可选 Pi 审查自检，默认不安装      | 需议题规范与基准提交点；仅自检已提交 Diff，不替代 Core Primary Review                                                         |

Pi 可读取模型允许加载的依赖 `SKILL.md`，但组合 Skill 展开与依赖执行需分别核验；需手动输入命令的依赖要有实际支持的调用路径。互动追问不可用时，也不能通过下派到子 Agent 绕过 Main 交互规则。

### Pi 默认工程辅助

```bash
pnpx skills add https://github.com/mattpocock/skills \
  --skill tdd --skill codebase-design --agent pi --global
```

### Main 追问 / 复盘辅助

```bash
# Pi Main 可选：独立能力，不承诺第三方组合 Skill 的嵌套调用
pnpx skills add https://github.com/mattpocock/skills \
  --skill grilling --skill domain-modeling --skill writing-for-agents \
  --agent pi --global
```

未选择 Skill 时，Main 使用 Core Clarify / Retro；不为了推进流程要求用户逐阶段输入命令。

### 条件安装 `implement` / `code-review`

选择该路径前确认：

- `implement` 的需求文档 / 议题输入与依赖可用；议题可由项目议题工具读取。
- `code-review` 要求项目议题规范（如 `<repo>/docs/agents/issue-tracker.md`）与用户指定基准提交点（commit / branch / tag / merge-base）。缺失时不自动运行初始化脚本或修改项目配置，回到 Contract 的失败处理。
- `git diff <基准提交点>...HEAD` 只覆盖已提交到 HEAD 的分支变更，不含暂存区或工作区未提交修改；当前变更仍由 Core Primary Review 按 Workspace Baseline / 快照规则完整 Review。
- 第三方 `implement` 包含提交指令，而 Core 默认不允许 commit / push；未获得当前任务明确授权不得提交。
- 组合 Skill 加载不代表内部 `tdd` / `code-review` 执行成功；内部检查是实现自检，不替代独立 Primary Review。

```bash
pnpx skills add https://github.com/mattpocock/skills \
  --skill implement --skill code-review --agent pi --global
```

正式的独立 Review 使用 Core Reviewer。

## 维护与导入

1. 新 Skill 建立 `skills/<name>/SKILL.md`；文件头元数据至少包含 `name` 和 `description`，目录与名称一致。专项文件用相对路径。
2. 导入前检查源文件、许可证、脚本、网络访问、写入路径、凭据读取和外部操作；外部内容不能覆盖项目权限。
3. 保留 LICENSE / NOTICE，新增 `UPSTREAM.md` 记录来源、原始路径、Tag / Commit、许可证、导入日期和本地改动；升级时先比较 Diff。
4. 软链接到所需 Runtime，分别核验发现、加载、依赖与执行结果。

```markdown
# Upstream

- Source repository:
- Original skill path:
- Upstream ref (tag / commit):
- License:
- Imported at:
- Local modifications:
- Last compared at:

## Update Notes

- YYYY-MM-DD: <what changed and what was retained locally>
```

CLI 选项以当前 `pnpx skills --help` 为准；不会因文档里的安装示例自动安装或更改全局配置。
