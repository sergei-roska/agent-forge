import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

export type TargetClass = 'local' | 'disposable' | 'shared' | 'production';

export interface SandboxTarget {
  id: string;
  class: TargetClass;
  uri?: string;
  /** settings.php $databases key that points at the dedicated disposable database. */
  database_key?: string;
  note?: string;
}

export interface SandboxConfig {
  enabled: boolean;
  artifact_dir: string;
  retention_days: number;
  allowed_targets: SandboxTarget[];
}

const DEFAULT_CONFIG: SandboxConfig = {
  enabled: false,
  artifact_dir: '.agent-forge/artifacts/drupal-sandbox',
  retention_days: 7,
  allowed_targets: [],
};

export async function loadSandboxConfig(projectRoot: string): Promise<SandboxConfig> {
  const configPath = resolve(projectRoot, '.drupal-sandbox.json');
  let raw: Record<string, unknown> = {};
  try {
    raw = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      throw new Error('Invalid .drupal-sandbox.json: ' + (error instanceof Error ? error.message : String(error)));
    }
    // Missing config => defaults => disabled.
    return { ...DEFAULT_CONFIG };
  }

  const targets: SandboxTarget[] = Array.isArray(raw.allowed_targets)
    ? (raw.allowed_targets as any[])
        .filter((t) => t && typeof t.id === 'string')
        .map((t) => ({
          id: String(t.id),
          class: (['local', 'disposable', 'shared', 'production'] as TargetClass[]).includes(t.class)
            ? (t.class as TargetClass)
            : ('shared' as TargetClass),
          uri: typeof t.uri === 'string' ? t.uri : undefined,
          database_key: typeof t.database_key === 'string' ? t.database_key : undefined,
          note: typeof t.note === 'string' ? t.note : undefined,
        }))
    : [];

  return {
    enabled: raw.enabled === true,
    artifact_dir:
      typeof raw.artifact_dir === 'string' && raw.artifact_dir.trim() ? raw.artifact_dir : DEFAULT_CONFIG.artifact_dir,
    retention_days:
      typeof raw.retention_days === 'number' && Number.isFinite(raw.retention_days)
        ? Math.min(365, Math.max(1, Math.floor(raw.retention_days)))
        : DEFAULT_CONFIG.retention_days,
    allowed_targets: targets,
  };
}
