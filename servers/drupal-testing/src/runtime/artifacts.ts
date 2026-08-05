import { createHash, randomUUID } from 'node:crypto';
import {
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, relative, resolve } from 'node:path';
import type { TestingConfig } from '../config.js';
import type { TestRunManifest } from '../contracts/types.js';
import { boundedText, redactSecrets, resolveInside, resolveSafeWritePath } from './safety.js';

const RUN_ID_PATTERN = /^(?:test|quality)-[0-9a-f-]{36}$/;

export class ArtifactStore {
  readonly root: string;

  constructor(
    private readonly projectRoot: string,
    private readonly config: TestingConfig,
  ) {
    this.root = resolveInside(projectRoot, config.artifact_dir);
  }

  async initialize(): Promise<void> {
    await resolveSafeWritePath(this.projectRoot, this.config.artifact_dir);
    await mkdir(this.root, { recursive: true });
    await this.cleanupExpired();
  }

  async createRun(kind: 'test' | 'quality'): Promise<{ test_run_id: string; directory: string }> {
    await this.initialize();
    const testRunId = kind + '-' + randomUUID();
    const directory = resolveInside(this.root, testRunId);
    await mkdir(directory, { recursive: false });
    return { test_run_id: testRunId, directory };
  }

  async writeText(
    testRunId: string,
    name: string,
    content: string,
  ): Promise<{ relative_path: string; truncated: boolean }> {
    const directory = this.runDirectory(testRunId);
    const safeName = basename(name);
    const bounded = boundedText(redactSecrets(content), this.config.max_run_bytes);
    const path = resolveInside(directory, safeName);
    await writeFile(path, bounded.text, 'utf8');
    return {
      relative_path: relative(this.root, path).split('\\').join('/'),
      truncated: bounded.truncated,
    };
  }

  async writeJson(testRunId: string, name: string, value: unknown): Promise<string> {
    const serialized = JSON.stringify(value, null, 2) + '\n';
    const result = await this.writeText(testRunId, name, serialized);
    return result.relative_path;
  }

  async writeManifest(manifest: TestRunManifest): Promise<string> {
    return this.writeJson(manifest.test_run_id, 'manifest.json', manifest);
  }

  async readManifest(testRunId: string): Promise<TestRunManifest> {
    const path = resolveInside(this.runDirectory(testRunId), 'manifest.json');
    return JSON.parse(await readFile(path, 'utf8')) as TestRunManifest;
  }

  async collect(
    testRunId: string,
    includeOutput: boolean,
    maxChars: number,
  ): Promise<{
    manifest: TestRunManifest;
    artifacts: Array<{
      name: string;
      relative_path: string;
      size_bytes: number;
      sha256: string;
      excerpt?: string;
      truncated?: boolean;
    }>;
    unavailable_sources: string[];
  }> {
    const directory = this.runDirectory(testRunId);
    const manifest = await this.readManifest(testRunId);
    const entries = (await readdir(directory, { withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .sort((a, b) => a.name.localeCompare(b.name));

    const artifacts = [];
    for (const entry of entries) {
      const path = resolveInside(directory, entry.name);
      const bytes = await readFile(path);
      const item: {
        name: string;
        relative_path: string;
        size_bytes: number;
        sha256: string;
        excerpt?: string;
        truncated?: boolean;
      } = {
        name: entry.name,
        relative_path: relative(this.root, path).split('\\').join('/'),
        size_bytes: bytes.byteLength,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      };
      if (includeOutput && (entry.name === 'stdout.log' || entry.name === 'stderr.log')) {
        const bounded = boundedText(bytes.toString('utf8'), maxChars);
        item.excerpt = bounded.text;
        item.truncated = bounded.truncated;
      }
      artifacts.push(item);
    }

    const names = new Set(entries.map((entry) => entry.name));
    const optionalSources = [
      ['junit.xml', 'PHPUnit JUnit XML'],
      ['watchdog.json', 'watchdog evidence'],
      ['browser-trace.zip', 'browser trace'],
      ['screenshots', 'browser screenshots'],
      ['sql.log', 'SQL instrumentation log'],
    ];

    return {
      manifest,
      artifacts,
      unavailable_sources: optionalSources
        .filter(([name]) => !names.has(name))
        .map(([, label]) => label + ' unavailable for this run'),
    };
  }

  private runDirectory(testRunId: string): string {
    if (!RUN_ID_PATTERN.test(testRunId)) {
      throw new Error('Invalid test_run_id.');
    }
    return resolveInside(this.root, testRunId);
  }

  private async cleanupExpired(): Promise<void> {
    const cutoff = Date.now() - this.config.retention_days * 24 * 60 * 60 * 1_000;
    let entries;
    try {
      entries = await readdir(this.root, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !RUN_ID_PATTERN.test(entry.name)) continue;
      const path = resolve(this.root, entry.name);
      try {
        const info = await stat(path);
        if (info.mtimeMs < cutoff) {
          await rm(path, { recursive: true, force: true });
        }
      } catch {
        // Retention is best effort and must not block a new run.
      }
    }
  }
}
