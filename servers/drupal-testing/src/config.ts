import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Executor, ResolvedExecutor } from './contracts/types.js';

export interface TestingConfig {
  artifact_dir: string;
  default_executor: Executor;
  allowed_executors: ResolvedExecutor[];
  allowed_test_db_fingerprints: string[];
  allowed_package_scripts: string[];
  default_timeout_ms: number;
  max_timeout_ms: number;
  max_output_bytes: number;
  max_run_bytes: number;
  retention_days: number;
  allow_network_checks: boolean;
}

const DEFAULT_CONFIG: TestingConfig = {
  artifact_dir: '.agent-forge/artifacts/drupal-testing',
  default_executor: 'auto',
  allowed_executors: ['local', 'lando', 'ddev'],
  allowed_test_db_fingerprints: [],
  allowed_package_scripts: ['test', 'test:unit', 'test:js'],
  default_timeout_ms: 900_000,
  max_timeout_ms: 3_600_000,
  max_output_bytes: 2 * 1024 * 1024,
  max_run_bytes: 50 * 1024 * 1024,
  retention_days: 14,
  allow_network_checks: false,
};

function finiteInt(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.floor(value)))
    : fallback;
}

function stringArray(value: unknown, fallback: string[]): string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
    ? [...new Set(value)]
    : fallback;
}

export async function loadTestingConfig(projectRoot: string): Promise<TestingConfig> {
  const configPath = resolve(projectRoot, '.drupal-testing.json');
  let raw: Record<string, unknown> = {};

  try {
    raw = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      throw new Error('Invalid .drupal-testing.json: ' + (error instanceof Error ? error.message : String(error)));
    }
  }

  const allowedExecutors = stringArray(raw.allowed_executors, DEFAULT_CONFIG.allowed_executors)
    .filter((item): item is ResolvedExecutor => item === 'local' || item === 'lando' || item === 'ddev');

  const defaultExecutor = raw.default_executor;
  const normalizedDefault: Executor =
    defaultExecutor === 'local' || defaultExecutor === 'lando' || defaultExecutor === 'ddev' || defaultExecutor === 'auto'
      ? defaultExecutor
      : DEFAULT_CONFIG.default_executor;

  return {
    artifact_dir: typeof raw.artifact_dir === 'string' && raw.artifact_dir.trim()
      ? raw.artifact_dir
      : DEFAULT_CONFIG.artifact_dir,
    default_executor: normalizedDefault,
    allowed_executors: allowedExecutors.length ? allowedExecutors : DEFAULT_CONFIG.allowed_executors,
    allowed_test_db_fingerprints: stringArray(
      raw.allowed_test_db_fingerprints,
      DEFAULT_CONFIG.allowed_test_db_fingerprints,
    ),
    allowed_package_scripts: stringArray(raw.allowed_package_scripts, DEFAULT_CONFIG.allowed_package_scripts),
    default_timeout_ms: finiteInt(
      raw.default_timeout_ms,
      DEFAULT_CONFIG.default_timeout_ms,
      1_000,
      DEFAULT_CONFIG.max_timeout_ms,
    ),
    max_timeout_ms: finiteInt(
      raw.max_timeout_ms,
      DEFAULT_CONFIG.max_timeout_ms,
      1_000,
      3_600_000,
    ),
    max_output_bytes: finiteInt(
      raw.max_output_bytes,
      DEFAULT_CONFIG.max_output_bytes,
      1_024,
      10 * 1024 * 1024,
    ),
    max_run_bytes: finiteInt(
      raw.max_run_bytes,
      DEFAULT_CONFIG.max_run_bytes,
      1_024,
      250 * 1024 * 1024,
    ),
    retention_days: finiteInt(raw.retention_days, DEFAULT_CONFIG.retention_days, 1, 365),
    allow_network_checks: raw.allow_network_checks === true,
  };
}

export function resolveTimeout(config: TestingConfig, requested?: number): number {
  const value = requested ?? config.default_timeout_ms;
  return Math.min(config.max_timeout_ms, Math.max(1_000, Math.floor(value)));
}
