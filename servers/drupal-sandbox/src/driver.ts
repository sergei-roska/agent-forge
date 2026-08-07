import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type DriverEnv = 'lando' | 'ddev' | 'local';

export interface DriverResult {
  ok: boolean;
  detail: string;
}

/**
 * Thin, safety-first Drush driver for sandbox lifecycle operations. It executes only
 * fixed, allowlisted Drush subcommands (never caller-supplied SQL) and never returns raw
 * SQL contents — snapshots are opaque gzip dumps written directly to the artifact area.
 */
export class SandboxDriver {
  private environment: DriverEnv | null = null;

  constructor(private rootDir: string) {}

  private detectEnvironment(): DriverEnv {
    if (this.environment) return this.environment;
    if (existsSync(join(this.rootDir, '.lando.yml'))) this.environment = 'lando';
    else if (existsSync(join(this.rootDir, '.ddev'))) this.environment = 'ddev';
    else this.environment = 'local';
    return this.environment;
  }

  private async drush(args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string; detail: string }> {
    const env = this.detectEnvironment();
    try {
      let stdout = '';
      let stderr = '';
      if (env === 'lando') {
        ({ stdout, stderr } = await execFileAsync('lando', ['drush', ...args], {
          cwd: this.rootDir,
          maxBuffer: 20 * 1024 * 1024,
          timeout: 300_000,
        }));
      } else if (env === 'ddev') {
        ({ stdout, stderr } = await execFileAsync('ddev', ['drush', ...args], {
          cwd: this.rootDir,
          maxBuffer: 20 * 1024 * 1024,
          timeout: 300_000,
        }));
      } else {
        const vendorDrush = resolve(this.rootDir, 'vendor/bin/drush');
        const drushCmd = existsSync(vendorDrush) ? vendorDrush : 'drush';
        ({ stdout, stderr } = await execFileAsync(drushCmd, args, {
          cwd: this.rootDir,
          maxBuffer: 20 * 1024 * 1024,
          timeout: 300_000,
        }));
      }
      return { ok: true, stdout, stderr, detail: 'ok' };
    } catch (error: any) {
      return { ok: false, stdout: '', stderr: '', detail: error?.stderr?.toString?.() || error?.message || String(error) };
    }
  }

  /**
   * Write an opaque, gzipped SQL dump of the target database to `dumpPath`. Uses
   * `drush sql:dump --result-file --gzip`; the file content is never read back or returned.
   */
  async dumpToArtifact(dumpPath: string, databaseKey?: string): Promise<DriverResult & { bytes?: number }> {
    const args = ['sql:dump', '--gzip', `--result-file=${dumpPath}`];
    if (databaseKey) args.push(`--database=${databaseKey}`);
    const res = await this.drush(args);
    if (!res.ok) return { ok: false, detail: `drush sql:dump failed: ${res.detail}` };
    // Some drush versions append `.gz`; probe both.
    const candidate = existsSync(dumpPath) ? dumpPath : existsSync(`${dumpPath}.gz`) ? `${dumpPath}.gz` : null;
    if (!candidate) return { ok: false, detail: 'drush sql:dump reported success but no dump file was found.' };
    const size = (await stat(candidate)).size;
    return { ok: true, detail: `Opaque dump written (${size} bytes).`, bytes: size };
  }

  /** Import an opaque dump into the disposable database key (drop first, then load). */
  async restoreFromArtifact(dumpPath: string, databaseKey: string): Promise<DriverResult> {
    if (!databaseKey) return { ok: false, detail: 'DRIVER_UNSUPPORTED: target has no database_key for an isolated clone.' };
    if (!existsSync(dumpPath) && !existsSync(`${dumpPath}.gz`)) {
      return { ok: false, detail: `Snapshot dump not found at ${dumpPath}.` };
    }
    const actualDump = existsSync(dumpPath) ? dumpPath : `${dumpPath}.gz`;
    const drop = await this.drush(['sql:drop', '-y', `--database=${databaseKey}`]);
    if (!drop.ok) return { ok: false, detail: `drush sql:drop (${databaseKey}) failed: ${drop.detail}` };
    // gunzip into the disposable DB via sql:query --file (drush handles gzip transparently in recent versions;
    // fall back to piping when needed is out of scope for this fixed-command driver).
    const load = await this.drush(['sql:query', '-y', `--database=${databaseKey}`, `--file=${actualDump}`]);
    if (!load.ok) return { ok: false, detail: `drush sql:query import (${databaseKey}) failed: ${load.detail}` };
    return { ok: true, detail: `Restored disposable clone database '${databaseKey}' from opaque dump.` };
  }

  /** Drop all tables in the disposable database key. */
  async dropDisposable(databaseKey: string): Promise<DriverResult> {
    if (!databaseKey) return { ok: false, detail: 'DRIVER_UNSUPPORTED: target has no database_key for an isolated clone.' };
    const res = await this.drush(['sql:drop', '-y', `--database=${databaseKey}`]);
    if (!res.ok) return { ok: false, detail: `drush sql:drop (${databaseKey}) failed: ${res.detail}` };
    return { ok: true, detail: `Dropped disposable clone database '${databaseKey}'.` };
  }

  relativeArtifact(absPath: string): string {
    return relative(this.rootDir, absPath);
  }
}
