import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const mocked = vi.hoisted(() => ({ gate: vi.fn(), scan: vi.fn() }));
vi.mock('../../src/indexer/embedding/backendGuard.js', () => ({
  gateBackendAgainstIndex: (...args: unknown[]) => mocked.gate(...args),
  assertPreflightMatchesIndex: vi.fn(),
  readExistingIndexFacts: vi.fn().mockResolvedValue({}),
}));
vi.mock('../../src/indexer/scanner/FileScanner.js', () => ({
  scanProject: (...args: unknown[]) => mocked.scan(...args),
}));
vi.mock('../../src/indexer/scanner/FingerprintDiffer.js', () => ({
  FingerprintDiffer: class { diff = vi.fn().mockResolvedValue([]); },
}));
vi.mock('../../src/indexer/chunking/ChunkerDispatcher.js', () => ({
  ChunkerDispatcher: class { dispatch = vi.fn().mockResolvedValue({
    chunks_created: 0, files_processed: 0, files_errored: 0, warnings: [],
  }); },
}));
vi.mock('../../src/indexer/IndexReconciler.js', () => ({ reconcileIndex: vi.fn() }));

import { RunCoordinator } from '../../src/indexer/RunCoordinator.js';
import { openDb } from '../../src/storage/sqlite.js';
import { IndexRunsRepo } from '../../src/storage/repositories/IndexRunsRepo.js';

describe('RunCoordinator project lease lifecycle', () => {
  const originalDataRoot = process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'];
  let root: string;
  let project: string;
  const coordinators: RunCoordinator[] = [];

  function setup(): RunCoordinator {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'lmi-coordinator-test-'));
    process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = root;
    project = path.join(root, 'project');
    fs.mkdirSync(project);
    const coordinator = new RunCoordinator();
    coordinators.push(coordinator);
    vi.spyOn(coordinator as never, '_runPipeline' as never).mockResolvedValue(undefined as never);
    vi.spyOn(coordinator as never, '_preflightBackend' as never).mockResolvedValue({
      backend: {} as never,
      name: 'openrouter',
      model: 'test-model',
      vectorDim: 4,
    } as never);
    return coordinator;
  }

  function cleanupCoordinator(coordinator: RunCoordinator): void {
    const internal = coordinator as unknown as {
      lock: { release(projectPath: string, ownerId: string): boolean };
      leaseHeartbeats: Map<string, NodeJS.Timeout>;
    };
    for (const [runId, timer] of internal.leaseHeartbeats) {
      clearInterval(timer);
      internal.lock.release(project, runId);
    }
    internal.leaseHeartbeats.clear();
  }

  afterEach(() => {
    for (const coordinator of coordinators.splice(0)) cleanupCoordinator(coordinator);
    if (root) fs.rmSync(root, { recursive: true, force: true });
    if (originalDataRoot === undefined) delete process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'];
    else process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = originalDataRoot;
    vi.restoreAllMocks();
  });

  it('reserves before deferred preflight and blocks starts and deletion', async () => {
    const coordinator = setup();
    let releaseGate!: () => void;
    mocked.gate.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseGate = resolve; }));

    const firstStart = coordinator.start({ project_path: project, phases: ['embedding'], enrich: false });
    await vi.waitFor(() => expect(mocked.gate).toHaveBeenCalledOnce());
    const secondStart = await coordinator.start({ project_path: project, phases: ['discovery'] });
    expect(secondStart.status).toBe('already_running');
    await expect(coordinator.deleteProjectIndex(project)).rejects.toThrow(/owns the project lease/);

    releaseGate();
    const started = await firstStart;
    expect(started.status).toBe('started');
    await expect(coordinator.deleteProjectIndex(project)).rejects.toThrow(/owns the project lease/);
  });

  it('releases the lease and records an error when preflight fails', async () => {
    const coordinator = setup();
    mocked.gate.mockRejectedValueOnce(new Error('preflight failed'));

    await expect(coordinator.start({ project_path: project, phases: ['embedding'], enrich: false }))
      .rejects.toThrow('preflight failed');

    const db = openDb(project);
    expect(new IndexRunsRepo(db).getMostRecent(project)?.status).toBe('error');
    db.close();
    mocked.gate.mockResolvedValue(undefined);
    const next = await coordinator.start({ project_path: project, phases: ['discovery'] });
    expect(next.status).toBe('started');
  });

  it('persists a discovery pause and resumes with the original options', async () => {
    const coordinator = setup();
    let releaseScan!: (files: never[]) => void;
    mocked.scan.mockImplementationOnce(() => new Promise((resolve) => { releaseScan = resolve; }));
    vi.spyOn(coordinator as never, '_runPipeline' as never).mockRestore();

    const started = await coordinator.start({
      project_path: project,
      phases: ['discovery', 'embedding'],
      batch_size: 7,
      max_file_size_kb: 37,
      enrich: false,
      force: true,
      include_globs: ['src/**/*.ts'],
      exclude_globs: ['vendor/**'],
      priority: 'user_focus',
    });
    await vi.waitFor(() => expect(mocked.scan).toHaveBeenCalledOnce());
    const pausePromise = coordinator.pause(started.run_id);
    releaseScan([]);
    const paused = await pausePromise;
    expect(paused.status).toBe('paused');

    const resumeSpy = vi.spyOn(coordinator, 'start').mockResolvedValue({
      run_id: 'resumed-run', status: 'started', project_path: project,
      phases: ['embedding'], message: 'started',
    });
    const resumed = await coordinator.resume(started.run_id, project);
    expect(resumed.status).toBe('resumed');
    expect(resumeSpy).toHaveBeenCalledWith(expect.objectContaining({
      project_path: project,
      phases: ['embedding'],
      batch_size: 7,
      max_file_size_kb: 37,
      enrich: false,
      force: true,
      include_globs: ['src/**/*.ts'],
      exclude_globs: ['vendor/**'],
      priority: 'user_focus',
    }));
  });
});
