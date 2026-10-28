import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { getConfig } from '../config.js';
import { LOCK_TTL_MS } from '../constants.js';

export interface LockAcquired {
  acquired: true;
  stale_owner?: string;
}

export interface LockDenied {
  acquired: false;
  existing_run_id: string;
  lock_age_seconds: number;
}

export type LockResult = LockAcquired | LockDenied;

/** Persistent project leases shared by all indexer processes. */
export class ConcurrencyLock {
  private readonly active = new Map<string, string>();

  private openLeaseDb(): Database.Database {
    const configuredRoot = path.resolve(getConfig().dataRoot);
    fs.mkdirSync(configuredRoot, { recursive: true });
    const root = fs.realpathSync(configuredRoot);
    const filename = path.join(root, '.indexer-leases.sqlite');
    let stat: fs.Stats | undefined;
    try { stat = fs.lstatSync(filename); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (stat) {
      if (stat.isSymbolicLink() || !stat.isFile() || path.dirname(fs.realpathSync(filename)) !== root) {
        throw new Error('Lease database must be a regular file inside the configured data root.');
      }
    }
    const db = new Database(filename);
    db.pragma('journal_mode = WAL');
    db.pragma('busy_timeout = 10000');
    db.exec(`CREATE TABLE IF NOT EXISTS project_leases (
      project_path TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      heartbeat_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    )`);
    return db;
  }

  reserve(projectPath: string, ownerId: string, now = Date.now()): LockResult {
    const projectKey = path.resolve(projectPath);
    const inProcess = this.active.get(projectKey);
    if (inProcess) {
      return { acquired: false, existing_run_id: inProcess, lock_age_seconds: 0 };
    }

    const db = this.openLeaseDb();
    try {
      return db.transaction((): LockResult => {
        const row = db.prepare('SELECT owner_id, heartbeat_at, expires_at FROM project_leases WHERE project_path = ?').get(projectKey) as
          | { owner_id: string; heartbeat_at: number; expires_at: number }
          | undefined;
        if (row && row.expires_at > now) {
          return {
            acquired: false,
            existing_run_id: row.owner_id,
            lock_age_seconds: Math.max(0, Math.floor((now - row.heartbeat_at) / 1000)),
          };
        }
        db.prepare(`INSERT INTO project_leases(project_path, owner_id, heartbeat_at, expires_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(project_path) DO UPDATE SET owner_id=excluded.owner_id,
            heartbeat_at=excluded.heartbeat_at, expires_at=excluded.expires_at`).run(
          projectKey, ownerId, now, now + LOCK_TTL_MS,
        );
        this.active.set(projectKey, ownerId);
        return { acquired: true, ...(row ? { stale_owner: row.owner_id } : {}) };
      }).immediate();
    } finally {
      db.close();
    }
  }

  heartbeat(projectPath: string, ownerId: string, now = Date.now()): boolean {
    const projectKey = path.resolve(projectPath);
    const db = this.openLeaseDb();
    try {
      const result = db.prepare(`UPDATE project_leases SET heartbeat_at = ?, expires_at = ?
      WHERE project_path = ? AND owner_id = ?`).run(now, now + LOCK_TTL_MS, projectKey, ownerId);
      return result.changes === 1;
    } finally {
      db.close();
    }
  }

  release(projectPath: string, ownerId: string): boolean {
    const projectKey = path.resolve(projectPath);
    const db = this.openLeaseDb();
    try {
      const result = db.prepare('DELETE FROM project_leases WHERE project_path = ? AND owner_id = ?').run(projectKey, ownerId);
      if (this.active.get(projectKey) === ownerId) this.active.delete(projectKey);
      return result.changes === 1;
    } finally {
      db.close();
    }
  }

  isLocked(projectPath: string): boolean {
    return this.active.has(path.resolve(projectPath));
  }
}
