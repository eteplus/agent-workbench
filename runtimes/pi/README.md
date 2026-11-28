# Pi入口

Pi主会话确认目标并分派任务，Herdr管理独立子代理。模型偏好与实际响应核实见 `core/model-routing.md`。

## 启动加载

在工作流仓库安装冻结依赖：

```bash
cd "$AGENT_WORKBENCH_ROOT"
pnpm install --frozen-lockfile --ignore-scripts
```

日常使用安装一次：

```bash
"$AGENT_WORKBENCH_ROOT/scripts/install-global.sh"
```

脚本只写用户级 Pi settings 的 `extensions` 路径并保留备份，不安装其他技能；`--uninstall` 只移除这条路径。安装后在目标仓库的 Herdr 管理窗口正常启动 `pi`。临时测试或排障仍可显式使用 `pi -e "$AGENT_WORKBENCH_ROOT/packages/pi/src/index.ts"`；同一路径重复会去重，不要加载不同副本。若其他扩展也注册了 /workflow 命令族，先用 `/workflow:doctor` 核对来源。

旧进程如果没加载扩展，单靠重载仓库文件不会启用工作流权限限制；需要重开 Pi 或按 Pi 的方式 reload。没有激活任务时，普通聊天工具不受限，工作流工具默认不加入模型声明。

## 日常使用

在Herdr管理的窗口中打开目标项目的普通Pi主会话。首次使用一个项目时，明确输入 `/workflow:setup` 完成一次模型家族、可选路径白名单和可选固定检查配置（路径留空为仓内安全范围，checks省略或{}表示未配置固定检查（已跳过自动检查）；expectedResponseModel仅在需要锁定后端响应版本时填写）；任务目录必须已被Git忽略。未配置项目输入 `/workflow <目标>` 只提示先运行 `/workflow:setup`，不会创建配置或任务。配置后输入 `/workflow <目标>`，程序让用户确认本次范围，创建或接续task.json、计划、任务单与基线，直接把恢复依据送进当前回合。

任务安全收尾后，下一任务仍在当前Main输入一句 `/workflow <新目标>`。未完成任务不能被新目标静默替换；需要暂离且没有活动执行时可用 `/workflow:leave`，原记录保留。不同任务与普通聊天按实际会话区间分别计量。

成功交付、安全回收且最后任务回复结束后，扩展自动解除绑定并恢复普通聊天；最后回复计入任务，之后不再注入该任务上下文或累计普通聊天用量。失败与未确认回收不会被写成已完成。

Main用工作流工具派实施、读实际差异、按风险选择 Main 审查或安排独立审查、原会话返修和复审。专用空窗由程序创建；分派成功后主会话简短说明并正常结束当前回复，Pi进程保留。有效结果或异常才续接模型，没有结果只做程序补查。最终代码需要用户检查当前差异后用 `/workflow:approve` 交互确认，不能由模型代批。

`/workflow:status` 显示执行者、下一步、范围依据、方案决定与费用覆盖，不把working或unknown当成正在执行或免费。`/workflow:leave` 仅在没有活动执行或不确定投递时解除绑定。一个会话不同时接多个任务，项目之间不沿用权限。

[在Pi中完成任务](adapter.md)说明完整操作、固定检查、失败恢复、费用与工具边界。技能发现、任务单和Herdr职责见[运行环境](../README.md)，第三方可选技能见[技能说明](../../skills/README.md)。

## 能力边界

- 任务状态唯一来自task.json；overview.md只作导航，提示词不执行权限限制。
- 配置和message.model不证明实际响应；具体模型看message.responseModel，未报告是unknown。
- 已完成隔离生命周期、官方Loader/Runner及无模型CLI装载验证；Main→Herdr→Pi 真实付费完整流程仍未实测。
- Pi退出后不自动重启或唤醒；恢复同一会话后补查结果。派发未确认时的对账与自动补救见 `packages/workflow/src/services/dispatch-coordinator.ts`，不承诺崩溃后的严格只执行一次或无人值守恢复。
- 必需技能缺失时停止该分支，可选技能缺失时说明后继续。额外浏览器、外部发送或新工具仍需明确适配与权限，不因激活任务自动开放。
