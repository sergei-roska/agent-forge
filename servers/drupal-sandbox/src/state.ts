import { mkdir, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { resolveInside } from './safety.js';

export interface SnapshotRecord {
  kind: 'snapshot';
  snapshot_id: string;
  target_id: string;
  target_fingerprint: string;
  dump_path: string;
  label?: string;
  created_at: string;
  retention_days: number;
  owner: 'drupal-sandbox';
}

export interface SandboxRecord {
  kind: 'sandbox';
  sandbox_id: string;
  target_id: string;
  target_fingerprint: string;
  database_key?: string;
  baseline_snapshot_id?: string;
  created_at: string;
  updated_at: string;
  retention_days: number;
  status: 'active' | 'destroyed';
  owner: 'drupal-sandbox';
}

export class SandboxStateStore {
  private dir: string;

  constructor(projectRoot: string, artifactDir: string) {
    this.dir = resolveInside(projectRoot, artifactDir);
  }

  private metaDir(): string {
    return resolve(this.dir, 'state');
  }

  private dumpsDir(): string {
    return resolve(this.dir, 'snapshots');
  }

  async ensureDirs(): Promise<{ dumps: string }> {
    await mkdir(this.metaDir(), { recursive: true });
    await mkdir(this.dumpsDir(), { recursive: true });
    return { dumps: this.dumpsDir() };
  }

  dumpPathFor(snapshotId: string): string {
    return resolve(this.dumpsDir(), `${snapshotId}.sql.gz`);
  }

  async writeSnapshot(record: SnapshotRecord): Promise<void> {
    await this.ensureDirs();
    await writeFile(resolve(this.metaDir(), `snapshot-${record.snapshot_id}.json`), JSON.stringify(record, null, 2));
  }

  async writeSandbox(record: SandboxRecord): Promise<void> {
    await this.ensureDirs();
    await writeFile(resolve(this.metaDir(), `sandbox-${record.sandbox_id}.json`), JSON.stringify(record, null, 2));
  }

  async getSnapshot(snapshotId: string): Promise<SnapshotRecord | null> {
    return this.readRecord<SnapshotRecord>(`snapshot-${snapshotId}.json`);
  }

  async getSandbox(sandboxId: string): Promise<SandboxRecord | null> {
    return this.readRecord<SandboxRecord>(`sandbox-${sandboxId}.json`);
  }

  async list(): Promise<{ sandboxes: SandboxRecord[]; snapshots: SnapshotRecord[] }> {
    const sandboxes: SandboxRecord[] = [];
    const snapshots: SnapshotRecord[] = [];
    let files: string[] = [];
    try {
      files = await readdir(this.metaDir());
    } catch {
      return { sandboxes, snapshots };
    }
    for (const file of files) {
      const record = await this.readRecord<SandboxRecord | SnapshotRecord>(file);
      if (!record) continue;
      if (record.kind === 'sandbox') sandboxes.push(record);
      else if (record.kind === 'snapshot') snapshots.push(record);
    }
    return { sandboxes, snapshots };
  }

  async removeSnapshotDump(snapshotId: string): Promise<void> {
    await rm(this.dumpPathFor(snapshotId), { force: true });
  }

  private async readRecord<T>(fileName: string): Promise<T | null> {
    try {
      return JSON.parse(await readFile(resolve(this.metaDir(), fileName), 'utf8')) as T;
    } catch {
      return null;
    }
  }
}

export function isExpired(createdAt: string, retentionDays: number): boolean {
  const created = Date.parse(createdAt);
  if (Number.isNaN(created)) return false;
  const ageMs = Date.now() - created;
  return ageMs > retentionDays * 24 * 60 * 60 * 1000;
}
