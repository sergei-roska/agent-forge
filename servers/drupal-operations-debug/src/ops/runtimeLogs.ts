import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type LogSource = 'php_cli' | 'php_fpm' | 'webserver' | 'container';
export type LogStatus = 'READ' | 'LOG_SOURCE_UNAVAILABLE';
export type EnvKind = 'lando' | 'ddev' | 'docker' | 'local';

export interface LogEntry {
  line: string;
  severity?: string;
}

export interface LogSourceResult {
  source: LogSource;
  adapter: string;
  status: LogStatus;
  environment: EnvKind;
  entry_count: number;
  entries: LogEntry[];
  detail: string;
  truncated: boolean;
}

export interface CollectOptions {
  sources?: LogSource[];
  lines?: number;
  query?: string;
  severity?: string;
  container_service?: string;
}

const SEVERITY_HINTS = ['emergency', 'alert', 'critical', 'error', 'warning', 'notice', 'deprecated', 'fatal'];

/**
 * Inspect non-bootstrap runtime logs (CLI PHP, PHP-FPM, webserver, container stderr) for
 * Lando, DDEV, Docker, and local environments. This tool deliberately does NOT require a
 * Drupal bootstrap. When a source cannot be read, it returns LOG_SOURCE_UNAVAILABLE with a
 * reason — it must never present a missing source as a clean, empty log.
 */
export class RuntimeLogsAdapter {
  private environment: EnvKind | null = null;

  constructor(private rootDir: string) {}

  detectEnvironment(): EnvKind {
    if (this.environment) return this.environment;
    if (existsSync(join(this.rootDir, '.lando.yml')) || existsSync(join(this.rootDir, '.lando.local.yml'))) {
      this.environment = 'lando';
    } else if (existsSync(join(this.rootDir, '.ddev'))) {
      this.environment = 'ddev';
    } else if (
      existsSync(join(this.rootDir, 'docker-compose.yml')) ||
      existsSync(join(this.rootDir, 'docker-compose.yaml'))
    ) {
      this.environment = 'docker';
    } else {
      this.environment = 'local';
    }
    return this.environment;
  }

  async collect(options: CollectOptions): Promise<LogSourceResult[]> {
    const env = this.detectEnvironment();
    const lines = clampInt(options.lines ?? 200, 1, 5000);
    const requested = options.sources && options.sources.length
      ? options.sources
      : (['php_cli', 'php_fpm', 'webserver', 'container'] as LogSource[]);

    const results: LogSourceResult[] = [];
    for (const source of requested) {
      results.push(await this.collectSource(source, env, lines, options));
    }
    return results;
  }

  private async collectSource(
    source: LogSource,
    env: EnvKind,
    lines: number,
    options: CollectOptions,
  ): Promise<LogSourceResult> {
    // Containerized environments surface PHP/FPM/webserver logs through the container stream.
    if (env === 'lando' || env === 'ddev' || env === 'docker') {
      if (source === 'container' || source === 'php_fpm' || source === 'webserver' || source === 'php_cli') {
        return this.collectContainer(source, env, lines, options);
      }
    }

    switch (source) {
      case 'php_cli':
        return this.collectLocalPhpCli(env, lines, options);
      case 'php_fpm':
        return this.collectLocalFileGroup(source, env, lines, options, PHP_FPM_PATHS, 'php-fpm-log');
      case 'webserver':
        return this.collectLocalFileGroup(source, env, lines, options, WEBSERVER_PATHS, 'webserver-log');
      case 'container':
        return this.unavailable(source, env, 'local', 'No container runtime detected for this project root.');
    }
  }

  private async collectContainer(
    source: LogSource,
    env: EnvKind,
    lines: number,
    options: CollectOptions,
  ): Promise<LogSourceResult> {
    const service = options.container_service ?? defaultService(env);
    let cmd: { bin: string; args: string[] };
    if (env === 'lando') {
      cmd = { bin: 'lando', args: ['logs', '-s', service] };
    } else if (env === 'ddev') {
      cmd = { bin: 'ddev', args: ['logs', '-s', service] };
    } else {
      // docker
      if (!options.container_service) {
        return this.unavailable(
          source,
          env,
          `docker:${service}`,
          'Docker log inspection requires an explicit container_service (container name/id).',
        );
      }
      cmd = { bin: 'docker', args: ['logs', '--tail', String(lines), service] };
    }

    const run = await this.runCommand(cmd.bin, cmd.args);
    if (!run.ok) {
      return this.unavailable(
        source,
        env,
        `${env}:${service}`,
        `Could not read ${env} logs for service '${service}': ${run.detail}`,
      );
    }
    const raw = `${run.stdout}\n${run.stderr}`;
    return this.buildResult(source, env, `${env}:${service}`, raw, lines, options);
  }

  private async collectLocalPhpCli(
    env: EnvKind,
    lines: number,
    options: CollectOptions,
  ): Promise<LogSourceResult> {
    const run = await this.runCommand('php', ['-r', 'echo ini_get("error_log");']);
    const logPath = run.ok ? run.stdout.trim() : '';
    if (!logPath || logPath === 'syslog') {
      return this.unavailable(
        'php_cli',
        env,
        'local:php-cli',
        !run.ok
          ? `php CLI is not available on PATH: ${run.detail}`
          : 'PHP CLI error_log is not a readable file (unset or syslog); CLI errors are emitted to stderr instead.',
      );
    }
    const content = await this.tailFile(logPath, lines);
    if (content === null) {
      return this.unavailable('php_cli', env, `local:${logPath}`, `Configured error_log '${logPath}' is not readable.`);
    }
    return this.buildResult('php_cli', env, `local:${logPath}`, content, lines, options);
  }

  private async collectLocalFileGroup(
    source: LogSource,
    env: EnvKind,
    lines: number,
    options: CollectOptions,
    candidates: string[],
    adapterLabel: string,
  ): Promise<LogSourceResult> {
    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        const content = await this.tailFile(candidate, lines);
        if (content !== null) {
          return this.buildResult(source, env, `local:${candidate}`, content, lines, options);
        }
      }
    }
    return this.unavailable(
      source,
      env,
      `local:${adapterLabel}`,
      `No readable ${source} log found among known local paths (${candidates.join(', ')}).`,
    );
  }

  private buildResult(
    source: LogSource,
    env: EnvKind,
    adapter: string,
    raw: string,
    lines: number,
    options: CollectOptions,
  ): LogSourceResult {
    let allLines = raw.split('\n').map((l) => l.replace(/\s+$/, '')).filter((l) => l.length > 0);

    if (options.query) {
      const q = options.query.toLowerCase();
      allLines = allLines.filter((l) => l.toLowerCase().includes(q));
    }
    if (options.severity) {
      const sev = options.severity.toLowerCase();
      allLines = allLines.filter((l) => l.toLowerCase().includes(sev));
    }

    const truncated = allLines.length > lines;
    const tail = truncated ? allLines.slice(-lines) : allLines;
    const entries: LogEntry[] = tail.map((line) => ({ line, severity: detectSeverity(line) }));

    return {
      source,
      adapter,
      status: 'READ',
      environment: env,
      entry_count: entries.length,
      entries,
      detail: `Read ${entries.length} line(s) from ${adapter}${truncated ? ` (tail of ${lines})` : ''}.`,
      truncated,
    };
  }

  private unavailable(source: LogSource, env: EnvKind, adapter: string, detail: string): LogSourceResult {
    return {
      source,
      adapter,
      status: 'LOG_SOURCE_UNAVAILABLE',
      environment: env,
      entry_count: 0,
      entries: [],
      detail,
      truncated: false,
    };
  }

  private async runCommand(
    bin: string,
    args: string[],
  ): Promise<{ ok: boolean; stdout: string; stderr: string; detail: string }> {
    try {
      const { stdout, stderr } = await execFileAsync(bin, args, {
        cwd: this.rootDir,
        timeout: 20_000,
        maxBuffer: 10 * 1024 * 1024,
      });
      return { ok: true, stdout: stdout ?? '', stderr: stderr ?? '', detail: 'ok' };
    } catch (error: any) {
      // A non-zero exit can still carry useful stdout/stderr (e.g. docker logs of a stopped container).
      const stdout = error?.stdout?.toString?.() ?? '';
      const stderr = error?.stderr?.toString?.() ?? '';
      if (stdout || stderr) {
        return { ok: true, stdout, stderr, detail: 'ok (non-zero exit)' };
      }
      return { ok: false, stdout: '', stderr: '', detail: error?.message ?? String(error) };
    }
  }

  private async tailFile(path: string, lines: number): Promise<string | null> {
    try {
      const content = await readFile(path, 'utf8');
      const split = content.split('\n');
      return split.slice(-Math.min(split.length, lines * 4)).join('\n');
    } catch {
      return null;
    }
  }
}

const PHP_FPM_PATHS = [
  '/var/log/php-fpm.log',
  '/var/log/php-fpm/error.log',
  '/var/log/php7.4-fpm.log',
  '/var/log/php8.1-fpm.log',
  '/var/log/php8.2-fpm.log',
  '/var/log/php8.3-fpm.log',
];

const WEBSERVER_PATHS = [
  '/var/log/nginx/error.log',
  '/var/log/apache2/error.log',
  '/var/log/httpd/error_log',
];

function defaultService(env: EnvKind): string {
  if (env === 'lando') return 'appserver';
  if (env === 'ddev') return 'web';
  return 'web';
}

function detectSeverity(line: string): string | undefined {
  const lower = line.toLowerCase();
  for (const hint of SEVERITY_HINTS) {
    if (lower.includes(hint)) return hint;
  }
  return undefined;
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.floor(value)));
}
