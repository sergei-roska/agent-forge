import { afterAll, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { SearchEngine } from '../src/search/SearchEngine.js';
import { makeDoctorIndexTool, makeHealthCheckTool, makeIndexStatusTool } from '../src/tools/diagnosticsTools.js';
import { projectDataRootAt, lanceDbDir, sqliteDbPath } from '@agent-forge/local-memory-shared';
import { seedLanceDb, seedSqlite } from './fixtures.js';
import type { EmbedRequirement } from '../src/embedding/requirement.js';

const dataRootPromise = mkdtemp(join(tmpdir(), 'lms-diagnostics-'));
let dataRoot: string;
const projectPath = join(tmpdir(), 'lms-diagnostics-project');
const corruptProjectPath = `${projectPath}-corrupt`;
const unknownModelProjectPath = `${projectPath}-unknown-model`;

function engine(onProbe?: (requirement?: EmbedRequirement) => void): SearchEngine {
  const embedder = {
    embed: async () => ({ vector: [1, 0, 0, 0, 0, 0, 0, 0], backend: 'openrouter' as const }),
    probe: async (requirement?: EmbedRequirement) => {
      onProbe?.(requirement);
      return { available: true, backend: requirement?.backend ?? 'openrouter' as const };
    },
  };
  return new SearchEngine(embedder);
}

afterAll(async () => {
  if (dataRoot) await rm(dataRoot, { recursive: true, force: true });
});

describe('read-only diagnostics readiness', () => {
  it('does not report existing corrupt stores as ready or available', async () => {
    dataRoot = await dataRootPromise;
    process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = dataRoot;
    const root = projectDataRootAt(dataRoot, corruptProjectPath);
    const lancePath = lanceDbDir(corruptProjectPath);
    const sqlitePath = sqliteDbPath(corruptProjectPath);
    await mkdir(lancePath, { recursive: true });
    await writeFile(join(lancePath, 'not-a-lancedb'), 'corrupt');
    await mkdir(root, { recursive: true });
    const ownerDb = new Database(sqlitePath);
    ownerDb.exec(`CREATE TABLE owner (project_path TEXT); INSERT INTO owner VALUES ('${corruptProjectPath}')`);
    ownerDb.close();

    const search = engine();
    const health = await makeHealthCheckTool(search).handler({ project_path: corruptProjectPath, verbose: true });
    const healthData = health.data as { status: string; lancedb_available: boolean; sqlite_available: boolean };
    expect(healthData.status).toBe('degraded');
    expect(healthData.lancedb_available).toBe(false);
    expect(healthData.sqlite_available).toBe(false);
    expect(health.warnings?.some((warning) => /UNREADABLE|PROBE_FAILED|DOCTOR/.test(warning))).toBe(true);

    const doctor = await makeDoctorIndexTool(search).handler({ project_path: corruptProjectPath, auto_fix: false });
    const doctorData = doctor.data as { healthy: boolean; issues: { name: string; status: string }[] };
    expect(doctorData.healthy).toBe(false);
    expect(doctorData.issues.some((issue) => issue.name === 'sqlite_schema_version' && issue.status === 'error')).toBe(true);

    const status = await makeIndexStatusTool(search).handler({ project_path: corruptProjectPath });
    expect(status.warnings?.some((warning) => warning.includes('UNREADABLE'))).toBe(true);
    search.close();
  });

  it('reports ready when both stores expose usable retrieval', async () => {
    dataRoot = dataRoot || await dataRootPromise;
    process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = dataRoot;
    const root = projectDataRootAt(dataRoot, projectPath);
    await rm(root, { recursive: true, force: true });
    const filePath = join(projectPath, 'src', 'probe.ts');
    await mkdir(join(projectPath, 'src'), { recursive: true });
    await writeFile(filePath, 'export function diagnosticsProbe() {}');
    const chunks = [{
      chunk_id: 'diagnostics-probe', file_path: filePath, start_line: 1, end_line: 1,
      text: 'export function diagnosticsProbe() {}', vector: [1, 0, 0, 0, 0, 0, 0, 0],
    }];
    await seedLanceDb(dataRoot, projectPath, chunks, true);
    seedSqlite(dataRoot, projectPath, chunks);

    let probedRequirement: EmbedRequirement | undefined;
    const search = engine((requirement) => { probedRequirement = requirement; });
    const health = await makeHealthCheckTool(search).handler({ project_path: projectPath, verbose: true });
    const healthData = health.data as { status: string; index_capabilities: { semantic_search: boolean; keyword_search: boolean } };
    expect(healthData.status).toBe('ready');
    expect(healthData.index_capabilities.semantic_search).toBe(true);
    expect(healthData.index_capabilities.keyword_search).toBe(true);
    expect(probedRequirement).toMatchObject({
      backend: 'ollama', model: 'qwen3-embedding:4b', vectorDim: 8, source: 'provenance',
    });
    search.close();
  });

  it('does not probe or claim semantic readiness when model provenance is unknown', async () => {
    dataRoot = dataRoot || await dataRootPromise;
    process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = dataRoot;
    const root = projectDataRootAt(dataRoot, unknownModelProjectPath);
    await rm(root, { recursive: true, force: true });
    const filePath = join(unknownModelProjectPath, 'src', 'unknown.ts');
    await seedLanceDb(dataRoot, unknownModelProjectPath, [{
      chunk_id: 'unknown-model', file_path: filePath, start_line: 1, end_line: 1,
      text: 'unknown embedding provenance', vector: [1, 0, 0, 0, 0, 0, 0, 0],
    }], true);

    let probeCalls = 0;
    const search = engine(() => { probeCalls += 1; });
    const health = await makeHealthCheckTool(search).handler({ project_path: unknownModelProjectPath, verbose: true });
    const healthData = health.data as { status: string; index_capabilities: { semantic_search: boolean } };

    expect(healthData.status).toBe('degraded');
    expect(healthData.index_capabilities.semantic_search).toBe(false);
    expect(health.warnings?.some((warning) => warning.startsWith('EMBEDDING_MODEL_INCOMPATIBLE:'))).toBe(true);
    expect(probeCalls).toBe(0);
    search.close();
  });
});
