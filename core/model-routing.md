# 模型设置与实际响应核实

这里保留用户的具体模型偏好，并说明怎样核实请求配置、实际响应、独立审查和费用。名称只是偏好，准确Provider、Model ID和能力以当前环境为准。

## 1. Main Runtime 与模型

| Main Runtime | 模型偏好 | 默认 Thinking | 说明 |
|---|---|---|
| Pi | Claude Opus 5.5 或 GPT-6.1 Sol | `medium` | 当前 Pi Session 担任 Main / Planner；复杂规划可用 `high` |

主会话负责作决定和分派任务，把深入代码调查和实现交给子代理，从而少在主会话里重复读取长材料。这样做是否省钱，仍要靠费用统计确认。

## 2. Pi 子 Agent 模型偏好

| Agent | 模型偏好 | 默认 Thinking | 使用条件 |
|---|---|---|
| Repo / Web Researcher | DeepSeek V4.1 Flash | 按当前模型支持能力选择，见下文 | 存在阻断方案的跨模块未知项或外部技术检索时 |
| Implementer | DeepSeek V4.1 Flash | 按当前模型支持能力选择，见下文 | 各级交付文件实现；视觉任务需选择支持图片理解的模型 |
| Primary Reviewer | GPT-6 Luna | `medium`（复杂 Diff 用 `high`） | 所有 L2 代码变更；是否换用与 Implementer 不同的模型家族按风险与费用情况决定 |
| Tester | DeepSeek V4.1 Flash | 按当前模型支持能力选择，见下文 | 仅当需补充 Implementer 未覆盖的独立集成/E2E 验证时 |
| Expert | Claude Opus 5.5 | `medium` | 重大架构权衡或常规模型连续失败的疑难问题 |

明确的小任务优先尝试当前模型支持的低或中 Thinking；复杂状态、跨模块行为和疑难审查再提高。保留表中的具体模型偏好，不把不支持的 `medium/high` 参数套给所有模型；若当前模型只有固定强度，记录限制，不自行换模型。实际可用档位须按当前 CLI 与模型能力核实；尚未核实前保留已有可运行设置，而不是猜参数。一次修正暴露理解错误时先评估问题与证据，连续失败才按 §4 升级。低/中与原强度的质量、返工和总费用对照仍待实验，不能承诺降低费用。

## 3. 委派与运行时核验

- 启动新子 Agent 时显式传入目标 `--provider`、`--model` 与 Thinking 参数，不依赖全局隐式默认值。
- 只在目标模型不确定或需校验视觉能力（`images`）与单价（`cost`）时，运行一次 `pi --list-models [keyword]` 查询。
- 只读取 `PI_PROVIDER`、`PI_MODEL`、`PI_REASONING_LEVEL`，不打印全量环境或凭据。它们和 `message.model` 表示启动配置或请求模型。具体响应看 `message.responseModel`，未见写 `unknown`。`thinkingLevel` 是Pi请求等级，`providerThinkingLevel` 是供应商原值，不能混写为实际推理强度。新扩展从session_start登记准确会话路径，不用通配符猜文件。
- 目标配置不可用时，由主会话按已有偏好选择合规备用配置并记录原因，不擅自更换用户指定模型。无法满足独立审查硬约束时暂停分派，向用户说明。

## 4. 独立审查模型策略与升级成本闸门

### Reviewer 模型独立性（跨家族按需开启）

- 使用独立审查时，实施与审查默认使用独立子会话并核验实际响应模型；**是否额外换用不同模型家族由风险与费用情况决定**，不默认强制。Main 审查明确不是独立审查，不适用Reviewer独立性证据。
- 需要跨模型家族审查时（例如高风险契约、安全或并发改动）：
  1. 可在 `.agents/workflow/project.json` 设置 `policy.requireCrossFamilyReview: true`，由程序在配置校验与门禁处强制要求不同家族与不同实际响应模型（配置与核验细节见 `runtimes/pi/adapter.md`）。
  2. 默认优先选用 `GPT-6 Luna`（当 Implementer 为 DeepSeek / GLM / Claude 时），不可用时按 `GLM-5.3 Flash → GPT-6 Luna → Claude Sonnet 5.5` 选择。
  3. 已开启强制跨家族却无可用模型时暂停独立审查并说明限制，不得把主会话自查写成独立批准。

每轮累计真实响应。`expectedResponseModel`是可选的具体版本锁定，填写时实际响应必须匹配；未填写也必须取得本轮真实的`responseModel`，不能用请求别名代替。未知、混用、配置改变或无法配对使本轮证据无效，后续好回复不能消除；完成后冻结，新轮次不沿用旧证据。

### 升级与成本闸门

- **升级条件**：首轮 Review 检出 P1 属于正常迭代，由原 Implementer 模型修复，不升级模型；仅当同一问题连续两轮修复失败或无法定位根因时，才考虑升级到高阶模型（如 `Claude Sonnet 5.5` / `Claude Opus 5.5`）。
- **费用限制**：切换到明显更贵的模型前，向用户说明原因、目标和估价依据并取得确认。用户禁用设置和预算写进任务限制。当前Pi扩展支持配置时间预算事件；已知费用快照不是实时账单或自动停费开关。有限等待程序的费用观测阈值只结束等待，仍须核实编码进程，不能宣称硬扣费限制。

## 5. 全任务费用记录

新任务用 `/workflow:usage` 汇总已登记的主会话与子会话，保存源文件摘要、请求截止位置、已知估价、覆盖数量与缺失原因。只覆盖首次加载任务扩展后的记录，恢复不重置起点；之前的费用未知，不是免费。

普通输入、缓存读取、缓存写入和输出分开统计。思考token另列，不叠加到输出。工具只计 `toolResult.usage` 汇总，不再加 `nestedCalls`。全零usage、未知模型或价格均标不完整，不猜费率，不把估价称作实付。

需要离线汇总时，`task-usage.ts` 接受显式清单：`[{"session":"绝对会话路径","role":"main|implement|review","phase":"阶段","reason":"调用原因","thinking":"请求强度或unknown"}]`。同一路径和同一会话不能重复列入。阶段和原因来自清单声明，不是原始事件自动推定；跨阶段标mixed，不声称能逐请求精确归因。

快照不包含生成之后的新调用，会话结束后可补最终统计。压缩、新会话、重读和返工也纳入全任务成本，不承诺节费比例。
