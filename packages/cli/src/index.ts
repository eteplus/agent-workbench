import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  assertCondition,
  checkTaskGate,
  cleanupTaskPanes,
  cleanupTaskWorktree,
  cleanupTerminalArtifacts,
  computeTreeHash,
  formatErrorMessage,
  getTaskWorkingRoot,
  installGlobalExtension,
  loadTask,
  recoverCrashedChecks,
  renderTaskStatusReport,
  resolveActiveCheck,
  runDoctor,
  runTaskCheck,
  uninstallGlobalExtension,
  validateRuntimeConfig,
} from '@agent-workbench/workflow';

const extensionEntryPath = fileURLToPath(new URL('../../pi/src/index.ts', import.meta.url));

function readFlagValue(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0 || index + 1 >= args.length) {
    return undefined;
  }
  return args[index + 1];
}

function printUsage(): void {
  console.log(`用法：agent-workbench <子命令> [参数]

子命令：
  doctor [--cwd <目录>] [--task <任务目录>]
      只读检查 Git、项目配置、Herdr 与当前任务状态

  gate <tree|technical|final|cleanup|status> <任务目录>
      查看代码版本指纹、运行交付检查或打印任务状态

  cleanup <任务目录> [--artifacts] [--worktree]
      核对归属后安全关闭本任务子窗口；加 --artifacts 同步清理中间产物，加 --worktree（或 --artifacts）对干净的 worktree 进行回收

  check <run|resolve> <任务目录> [检查名或尝试ID]
      运行项目固定检查，或核实进程退出后解锁

  install-global [--uninstall] [--agent-dir <目录>] [--extension <路径>]
      将 Pi 扩展路径写入或移出 ~/.pi/agent/settings.json

  run-pi <配置文件或JSON> [Pi 透传参数...]
      带指定工作流配置启动 Pi
`);
}

async function handleDoctor(args: readonly string[]): Promise<number> {
  const cwd = resolve(readFlagValue(args, '--cwd') ?? process.cwd());
  const taskDirArg = readFlagValue(args, '--task');
  const agentDir = readFlagValue(args, '--agent-dir');
  const report = await runDoctor({
    cwd,
    ...(agentDir ? { agentDir: resolve(agentDir) } : {}),
    ...(taskDirArg ? { taskDir: resolve(taskDirArg) } : {}),
    extensionPath: extensionEntryPath,
  });
  console.log(JSON.stringify(report, null, 2));
  const hasError = report.checks.some((item) => item.status === 'error');
  return hasError ? 1 : 0;
}

function handleGate(args: readonly string[]): number {
  const mode = args[0];
  const taskDirArg = args[1];
  assertCondition(
    Boolean(mode && taskDirArg),
    'usage: gate <tree|technical|final|cleanup|status> <taskDir>',
  );
  const taskDir = resolve(taskDirArg);
  recoverCrashedChecks(taskDir);
  const task = loadTask(taskDir);
  if (mode === 'tree') {
    console.log(computeTreeHash(getTaskWorkingRoot(task), task.base));
    return 0;
  }
  if (mode === 'status') {
    console.log(renderTaskStatusReport(task));
    return 0;
  }
  assertCondition(
    mode === 'technical' || mode === 'final' || mode === 'cleanup',
    `unknown_gate_mode:${mode}`,
  );
  const result = checkTaskGate(task, mode);
  console.log(JSON.stringify(result, null, 2));
  return 0;
}

async function handleCleanup(args: readonly string[]): Promise<number> {
  const taskDirArg = args.find((item) => !item.startsWith('--'));
  assertCondition(Boolean(taskDirArg), 'usage: cleanup <taskDir> [--artifacts] [--worktree]');
  const taskDir = resolve(taskDirArg!);
  const includeArtifacts = args.includes('--artifacts');
  const includeWorktree = args.includes('--worktree') || includeArtifacts;
  const panes = await cleanupTaskPanes({
    taskDir,
    mainPane: process.env.HERDR_PANE_ID ?? null,
    managed: process.env.HERDR_ENV === '1',
  });
  const artifacts = includeArtifacts ? cleanupTerminalArtifacts(taskDir) : undefined;
  const loaded = loadTask(taskDir);
  const worktreeCleanup =
    includeWorktree && loaded.workspaceMode === 'worktree'
      ? cleanupTaskWorktree(loaded)
      : undefined;
  console.log(
    JSON.stringify(
      {
        panes,
        ...(artifacts ? { artifacts } : {}),
        ...(worktreeCleanup ? { worktreeCleanup } : {}),
      },
      null,
      2,
    ),
  );
  return panes.complete ? 0 : 1;
}

async function handleCheck(args: readonly string[]): Promise<number> {
  const sub = args[0];
  const taskDirArg = args[1];
  assertCondition(Boolean(sub && taskDirArg), 'usage: check <run|resolve> <taskDir> [arg]');
  const taskDir = resolve(taskDirArg);
  if (sub === 'run') {
    const result = await runTaskCheck(taskDir, args[2]);
    console.log(JSON.stringify(result, null, 2));
    return result.status === 'failed' ? 1 : 0;
  }
  if (sub === 'resolve') {
    const record = resolveActiveCheck(taskDir, args[2]);
    console.log(JSON.stringify(record, null, 2));
    return 0;
  }
  assertCondition(false, `unknown_check_action:${sub}`);
}

function handleInstallGlobal(args: readonly string[]): number {
  const uninstall = args.includes('--uninstall');
  const agentDir = readFlagValue(args, '--agent-dir');
  const extensionPath = resolve(readFlagValue(args, '--extension') ?? extensionEntryPath);
  const result = uninstall
    ? uninstallGlobalExtension({
        ...(agentDir ? { agentDir: resolve(agentDir) } : {}),
        extensionPath,
      })
    : installGlobalExtension({
        ...(agentDir ? { agentDir: resolve(agentDir) } : {}),
        extensionPath,
      });
  console.log(JSON.stringify(result, null, 2));
  return 0;
}

function handleRunPi(args: readonly string[]): Promise<number> {
  const [configArg, ...piArgs] = args;
  assertCondition(Boolean(configArg), 'usage: run-pi <config-file-or-json> [pi-args...]');
  const trimmed = configArg.trim();
  const parsed: unknown = trimmed.startsWith('{')
    ? JSON.parse(trimmed)
    : (() => {
        const configPath = resolve(trimmed);
        assertCondition(existsSync(configPath), 'workflow_config_file_missing');
        return JSON.parse(readFileSync(configPath, 'utf8'));
      })();
  validateRuntimeConfig(parsed);

  return new Promise<number>((done) => {
    const child = spawn('pi', ['--extension', extensionEntryPath, ...piArgs], {
      stdio: 'inherit',
      env: {
        ...process.env,
        WORKFLOW_RUNTIME_CONFIG: trimmed.startsWith('{') ? trimmed : resolve(trimmed),
      },
    });
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
      process.on(signal, () => child.kill(signal));
    }
    child.on('error', (error) => {
      console.error(`pi_spawn_failed=${error.message}`);
      done(2);
    });
    child.on('exit', (code, signal) => {
      if (signal) {
        done(128 + (osConstants.signals[signal] ?? 1));
      } else {
        done(code ?? 1);
      }
    });
  });
}

export async function runCli(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h') {
    printUsage();
    return 0;
  }
  switch (command) {
    case 'doctor':
      return handleDoctor(rest);
    case 'gate':
      return handleGate(rest);
    case 'cleanup':
      return handleCleanup(rest);
    case 'check':
      return handleCheck(rest);
    case 'install-global':
      return handleInstallGlobal(rest);
    case 'run-pi':
      return handleRunPi(rest);
    default:
      console.error(`未知子命令：${command}`);
      printUsage();
      return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(formatErrorMessage(error));
      process.exitCode = 2;
    });
}
