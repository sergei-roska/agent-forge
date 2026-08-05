import { access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { relative, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import type { TestingConfig } from '../config.js';
import { resolveTimeout } from '../config.js';
import type {
  CommandSpec,
  ExecutionOutcome,
  Executor,
  ProcessResult,
  ResolvedExecutor,
  TestLevel,
  TestRunManifest,
} from '../contracts/types.js';
import { ArtifactStore } from './artifacts.js';
import { inspectEnvironment, resolveExecutor } from './environment.js';
import {
  boundedText,
  normalizeRelativePath,
  redactSecrets,
  resolveInside,
} from './safety.js';

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function displayCommand(command: string, args: string[]): string {
  return redactSecrets([command, ...args].map((part) => JSON.stringify(part)).join(' '));
}

export function wrapPhpExecutable(
  executor: ResolvedExecutor,
  projectRoot: string,
  executable: string,
  args: string[],
): CommandSpec {
  const relativeExecutable = relative(projectRoot, executable).split('\\').join('/');
  if (executor === 'lando') {
    const commandArgs = ['php', relativeExecutable, ...args];
    return {
      command: 'lando',
      args: commandArgs,
      cwd: projectRoot,
      display: displayCommand('lando', commandArgs),
    };
  }
  if (executor === 'ddev') {
    const commandArgs = ['exec', 'php', relativeExecutable, ...args];
    return {
      command: 'ddev',
      args: commandArgs,
      cwd: projectRoot,
      display: displayCommand('ddev', commandArgs),
    };
  }
  return {
    command: executable,
    args,
    cwd: projectRoot,
    display: displayCommand(executable, args),
  };
}

export function wrapComposerCommand(
  executor: ResolvedExecutor,
  projectRoot: string,
  args: string[],
): CommandSpec {
  if (executor === 'lando') {
    return {
      command: 'lando',
      args: ['composer', ...args],
      cwd: projectRoot,
      display: displayCommand('lando', ['composer', ...args]),
    };
  }
  if (executor === 'ddev') {
    return {
      command: 'ddev',
      args: ['composer', ...args],
      cwd: projectRoot,
      display: displayCommand('ddev', ['composer', ...args]),
    };
  }
  return {
    command: 'composer',
    args,
    cwd: projectRoot,
    display: displayCommand('composer', args),
  };
}

export function wrapNodeExecutable(
  executor: ResolvedExecutor,
  projectRoot: string,
  executable: string,
  args: string[],
): CommandSpec {
  if (executor !== 'local') {
    throw new Error('JavaScript executables require executor=local in v0.1; container tool names are project-specific.');
  }
  return {
    command: executable,
    args,
    cwd: projectRoot,
    display: displayCommand(executable, args),
  };
}

export async function runProcess(
  spec: CommandSpec,
  timeoutMs: number,
  maxOutputBytes: number,
): Promise<ProcessResult> {
  const started = Date.now();
  return await new Promise<ProcessResult>((resolveResult) => {
    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let settled = false;

    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: process.env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const append = (current: string, chunk: Buffer, output: 'stdout' | 'stderr'): string => {
      const combined = current + chunk.toString('utf8');
      const bounded = boundedText(combined, maxOutputBytes);
      if (output === 'stdout') stdoutTruncated ||= bounded.truncated;
      else stderrTruncated ||= bounded.truncated;
      return bounded.text;
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = append(stdout, chunk, 'stdout');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = append(stderr, chunk, 'stderr');
    });

    let spawnError: string | undefined;
    child.on('error', (error) => {
      spawnError = error.message;
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 2_000).unref();
    }, timeoutMs);
    timer.unref();

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveResult({
        exit_code: code,
        signal,
        timed_out: timedOut,
        stdout: redactSecrets(stdout),
        stderr: redactSecrets(stderr),
        stdout_truncated: stdoutTruncated,
        stderr_truncated: stderrTruncated,
        duration_ms: Date.now() - started,
        ...(spawnError ? { spawn_error: spawnError } : {}),
      });
    });
  });
}

export function classifyOutcome(result: ProcessResult): ExecutionOutcome {
  if (result.timed_out) return 'TIMEOUT';
  if (result.spawn_error) return 'ENVIRONMENT_ERROR';
  if (result.signal) return 'PROCESS_CRASH';
  if (result.exit_code === 0) return 'PASSED';

  const output = (result.stdout + '\n' + result.stderr).toLowerCase();
  if (
    /parse error|syntax error|typeerror:|cannot compile|compilation failed|ts\d{4}:/.test(output)
  ) {
    return 'COMPILE_ERROR';
  }
  if (
    /simpletest_db|bootstrap.*failed|database connection|failed to connect|base url|webdriver/.test(output)
  ) {
    return 'BOOTSTRAP_ERROR';
  }
  if (
    /assertionfailederror|failures!|tests:\s+\d+ failed|failed asserting|expect\(.*\).*received/.test(output)
  ) {
    return 'ASSERTION_FAILED';
  }
  return 'ENVIRONMENT_ERROR';
}

async function gitCommit(projectRoot: string): Promise<string | undefined> {
  const result = await runProcess(
    {
      command: 'git',
      args: ['rev-parse', 'HEAD'],
      cwd: projectRoot,
      display: 'git rev-parse HEAD',
    },
    5_000,
    1_024,
  );
  return result.exit_code === 0 ? result.stdout.trim() : undefined;
}

export async function buildTestCommand(args: {
  projectRoot: string;
  config: TestingConfig;
  executor: ResolvedExecutor;
  level: TestLevel;
  test_path?: string;
  filter?: string;
  testsuite?: string;
  group?: string;
  configuration?: string;
  package_script?: string;
}): Promise<CommandSpec> {
  if (args.level === 'javascript') {
    if (args.executor !== 'local') {
      throw new Error('JavaScript test execution requires executor=local in v0.1.');
    }
    const script = args.package_script || 'test';
    if (!args.config.allowed_package_scripts.includes(script)) {
      throw new Error('Package script is not allowlisted: ' + script);
    }
    const packageManager = await exists(resolve(args.projectRoot, 'pnpm-lock.yaml'))
      ? 'pnpm'
      : await exists(resolve(args.projectRoot, 'yarn.lock'))
        ? 'yarn'
        : 'npm';
    const commandArgs = packageManager === 'yarn' ? [script] : ['run', script];
    if (args.test_path) {
      commandArgs.push('--', normalizeRelativePath(args.projectRoot, args.test_path));
    }
    return wrapNodeExecutable(args.executor, args.projectRoot, packageManager, commandArgs);
  }

  const phpunitCandidates = [
    resolve(args.projectRoot, 'vendor/bin/phpunit'),
    resolve(args.projectRoot, 'web/core/vendor/bin/phpunit'),
    resolve(args.projectRoot, 'docroot/core/vendor/bin/phpunit'),
  ];
  let phpunit: string | undefined;
  for (const candidate of phpunitCandidates) {
    if (await exists(candidate)) {
      phpunit = candidate;
      break;
    }
  }
  if (!phpunit) throw new Error('PHPUnit executable was not found.');

  const commandArgs = ['--colors=never', '--do-not-cache-result'];
  if (args.configuration) {
    commandArgs.push('--configuration', normalizeRelativePath(args.projectRoot, args.configuration));
  }
  if (args.testsuite) commandArgs.push('--testsuite', args.testsuite);
  if (args.group) commandArgs.push('--group', args.group);
  if (args.filter) commandArgs.push('--filter', args.filter);
  if (args.test_path) commandArgs.push(normalizeRelativePath(args.projectRoot, args.test_path));

  if (!args.testsuite && !args.filter && !args.test_path && !args.group) {
    throw new Error('A structured test selector is required: test_path, filter, testsuite, or group.');
  }
  return wrapPhpExecutable(args.executor, args.projectRoot, phpunit, commandArgs);
}

export async function executeRecordedRun(args: {
  projectRoot: string;
  config: TestingConfig;
  kind: 'test' | 'quality';
  runner: string;
  executor: ResolvedExecutor;
  command?: CommandSpec;
  level?: TestLevel;
  selector?: Record<string, unknown>;
  qualityCheck?: string;
  validationRunId?: string;
  timeoutMs?: number;
  environment: Record<string, unknown>;
  blockedReason?: string;
  warnings?: string[];
}): Promise<TestRunManifest> {
  const store = new ArtifactStore(args.projectRoot, args.config);
  const run = await store.createRun(args.kind);
  const startedAt = new Date().toISOString();
  let result: ProcessResult;

  if (args.blockedReason || !args.command) {
    result = {
      exit_code: null,
      signal: null,
      timed_out: false,
      stdout: '',
      stderr: args.blockedReason || 'Execution command unavailable.',
      stdout_truncated: false,
      stderr_truncated: false,
      duration_ms: 0,
      spawn_error: args.blockedReason || 'Execution command unavailable.',
    };
  } else {
    result = await runProcess(
      args.command,
      resolveTimeout(args.config, args.timeoutMs),
      args.config.max_output_bytes,
    );
  }

  const stdoutArtifact = await store.writeText(run.test_run_id, 'stdout.log', result.stdout);
  const stderrArtifact = await store.writeText(run.test_run_id, 'stderr.log', result.stderr);
  const outcome = classifyOutcome(result);
  const failureOutput = outcome === 'PASSED'
    ? undefined
    : boundedText((result.stderr || result.stdout || args.blockedReason || '').trim(), 8_000).text;

  const commitHash = await gitCommit(args.projectRoot);
  const command = args.command || {
    command: '[blocked]',
    args: [],
    display: '[blocked before execution]',
    cwd: args.projectRoot,
  };
  const manifest: TestRunManifest = {
    schema_version: '1.0',
    test_run_id: run.test_run_id,
    ...(args.validationRunId ? { validation_run_id: args.validationRunId } : {}),
    kind: args.kind,
    project_root: args.projectRoot,
    ...(commitHash ? { commit_hash: commitHash } : {}),
    runner: args.runner,
    ...(args.level ? { test_level: args.level } : {}),
    ...(args.selector ? { selector: args.selector } : {}),
    ...(args.qualityCheck ? { quality_check: args.qualityCheck } : {}),
    executor: args.executor,
    command: {
      executable: command.command,
      args: command.args.map(redactSecrets),
      display: command.display,
    },
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    duration_ms: result.duration_ms,
    exit_code: result.exit_code,
    signal: result.signal,
    execution_outcome: outcome,
    environment: args.environment,
    artifacts: [stdoutArtifact.relative_path, stderrArtifact.relative_path, 'manifest.json'],
    warnings: [
      ...(args.warnings || []),
      ...(stdoutArtifact.truncated ? ['stdout artifact was truncated'] : []),
      ...(stderrArtifact.truncated ? ['stderr artifact was truncated'] : []),
    ],
    ...(failureOutput ? { failure_details: failureOutput } : {}),
  };
  await store.writeManifest(manifest);
  return manifest;
}

export async function executeTest(args: {
  projectRoot: string;
  config: TestingConfig;
  requestedExecutor: Executor;
  level: TestLevel;
  test_path?: string;
  filter?: string;
  testsuite?: string;
  group?: string;
  configuration?: string;
  package_script?: string;
  validation_run_id?: string;
  timeout_ms?: number;
}): Promise<TestRunManifest> {
  const inspection = await inspectEnvironment(args.projectRoot, args.requestedExecutor, args.config);
  const executor = await resolveExecutor(args.projectRoot, args.requestedExecutor, args.config);
  const capability = inspection.capabilities.find((item) => item.capability === args.level);
  const selector = {
    test_path: args.test_path,
    filter: args.filter,
    testsuite: args.testsuite,
    group: args.group,
    configuration: args.configuration,
    package_script: args.package_script,
  };

  let command: CommandSpec | undefined;
  let blockedReason: string | undefined;
  if (!capability?.available) {
    blockedReason = 'Test capability blocked: ' + (capability?.missing.join(', ') || 'unknown prerequisite');
  } else {
    try {
      command = await buildTestCommand({
        projectRoot: args.projectRoot,
        config: args.config,
        executor,
        level: args.level,
        test_path: args.test_path,
        filter: args.filter,
        testsuite: args.testsuite,
        group: args.group,
        configuration: args.configuration,
        package_script: args.package_script,
      });
    } catch (error) {
      blockedReason = error instanceof Error ? error.message : String(error);
    }
  }

  return executeRecordedRun({
    projectRoot: args.projectRoot,
    config: args.config,
    kind: 'test',
    runner: args.level === 'javascript' ? 'javascript-package-script' : 'phpunit',
    executor,
    command,
    level: args.level,
    selector,
    validationRunId: args.validation_run_id,
    timeoutMs: args.timeout_ms,
    environment: {
      capability,
      test_db: inspection.test_db,
      base_url_configured: inspection.base_url_configured,
      webdriver_configured: inspection.webdriver_configured,
    },
    blockedReason,
    warnings: inspection.warnings,
  });
}
