import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { MIGRATIONS } from '../../src/storage/migrations/index.js';
import { FingerprintsRepo } from '../../src/storage/repositories/FingerprintsRepo.js';
import { GraphRepo } from '../../src/storage/repositories/GraphRepo.js';
import { IndexRunsRepo } from '../../src/storage/repositories/IndexRunsRepo.js';
import { AstChunker } from '../../src/indexer/chunking/AstChunker.js';
import { ChunkerDispatcher } from '../../src/indexer/chunking/ChunkerDispatcher.js';

const createSourceFileMock = vi.hoisted(() => vi.fn());

vi.mock('typescript', async (importOriginal) => {
  const actual = await importOriginal<typeof import('typescript')>();
  createSourceFileMock.mockImplementation((...args: Parameters<typeof actual.default.createSourceFile>) =>
    actual.default.createSourceFile(...args),
  );
  return {
    ...actual,
    default: {
      ...actual.default,
      createSourceFile: createSourceFileMock,
    },
  };
});

const temporaryDirectories: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function createFixture(initialContent: string) {
  const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'local-memory-graph-'));
  temporaryDirectories.push(projectPath);
  const filePath = path.join(projectPath, 'sample.ts');
  fs.writeFileSync(filePath, initialContent);

  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  for (const migration of MIGRATIONS) db.exec(migration.sql);

  const fingerprints = new FingerprintsRepo(db);
  fingerprints.upsert({
    project_path: projectPath,
    file_path: filePath,
    status: 'pending_parse',
    retry_count: 0,
  });
  new IndexRunsRepo(db).create({
    run_id: 'run-1',
    project_path: projectPath,
    status: 'running',
  });

  return {
    projectPath,
    filePath,
    db,
    fingerprints,
    graph: new GraphRepo(db),
    dispatcher: new ChunkerDispatcher(db, projectPath),
    close: () => db.close(),
  };
}

function rows<T>(db: Database.Database, sql: string, ...params: unknown[]): T[] {
  return db.prepare(sql).all(...params) as T[];
}

describe('per-file graph replacement', () => {
  it('replaces removed calls and symbols, including null-chunk nodes, while repairing inbound edges', async () => {
    const fixture = createFixture(`function keep() {
  removedCall();
}
function deleted() {
  goneCall();
}
`);
    const { db, dispatcher, filePath, graph, projectPath } = fixture;

    try {
      const initial = await dispatcher.dispatch('run-1', 1);
      expect(initial.files_processed).toBe(1);

      const oldNodes = rows<{ node_id: string; symbol_name: string }>(
        db,
        'SELECT node_id, symbol_name FROM graph_nodes WHERE project_path = ? AND file_path = ?',
        projectPath,
        filePath,
      );
      const keepId = oldNodes.find((node) => node.symbol_name === 'keep')!.node_id;
      const deletedId = oldNodes.find((node) => node.symbol_name === 'deleted')!.node_id;

      graph.insertNodes([
        {
          node_id: 'external-caller',
          project_path: projectPath,
          file_path: path.join(projectPath, 'caller.ts'),
          symbol_name: 'caller',
          symbol_type: 'function',
          symbol_path: 'caller',
          chunk_id: null,
          start_line: 1,
          end_line: 3,
        },
        {
          node_id: 'old-null-chunk-node',
          project_path: projectPath,
          file_path: filePath,
          symbol_name: 'obsoleteWithoutChunk',
          symbol_type: 'function',
          symbol_path: 'obsoleteWithoutChunk',
          chunk_id: null,
          start_line: 20,
          end_line: 22,
        },
      ]);
      graph.insertEdges([
        {
          edge_id: 'incoming-keep',
          project_path: projectPath,
          source_node_id: 'external-caller',
          target_node_name: 'keep',
          target_node_id: keepId,
          relationship_type: 'calls',
        },
        {
          edge_id: 'incoming-deleted',
          project_path: projectPath,
          source_node_id: 'external-caller',
          target_node_name: 'deleted',
          target_node_id: deletedId,
          relationship_type: 'calls',
        },
        {
          edge_id: 'old-null-chunk-edge',
          project_path: projectPath,
          source_node_id: 'old-null-chunk-node',
          target_node_name: 'obsoleteTarget',
          target_node_id: null,
          relationship_type: 'calls',
        },
      ]);

      fs.writeFileSync(filePath, `function keep() {
  newCall();
}
function added() {
  addedCall();
}
`);
      fixture.fingerprints.updateStatus(projectPath, filePath, 'pending_parse');

      const updated = await dispatcher.dispatch('run-1', 1);
      expect(updated.files_processed).toBe(1);

      const currentNodes = rows<{ node_id: string; symbol_name: string }>(
        db,
        'SELECT node_id, symbol_name FROM graph_nodes WHERE project_path = ? AND file_path = ?',
        projectPath,
        filePath,
      );
      expect(currentNodes.find((node) => node.symbol_name === 'keep')?.node_id).toBe(keepId);
      expect(currentNodes.some((node) => node.symbol_name === 'deleted')).toBe(false);
      expect(currentNodes.some((node) => node.node_id === 'old-null-chunk-node')).toBe(false);
      expect(
        rows<{ target_node_name: string }>(
          db,
          `SELECT target_node_name FROM graph_edges
           WHERE project_path = ? AND source_node_id = ?`,
          projectPath,
          'external-caller',
        ),
      ).toHaveLength(2);

      const incomingKeep = db
        .prepare('SELECT target_node_id FROM graph_edges WHERE edge_id = ?')
        .get('incoming-keep') as { target_node_id: string | null };
      const incomingDeleted = db
        .prepare('SELECT target_node_id FROM graph_edges WHERE edge_id = ?')
        .get('incoming-deleted') as { target_node_id: string | null };
      expect(incomingKeep.target_node_id).toBe(keepId);
      expect(incomingDeleted.target_node_id).toBeNull();

      const fileEdges = rows<{ target_node_name: string }>(
        db,
        `SELECT e.target_node_name FROM graph_edges e
         JOIN graph_nodes n ON n.node_id = e.source_node_id
         WHERE n.project_path = ? AND n.file_path = ?`,
        projectPath,
        filePath,
      );
      expect(fileEdges.some((edge) => edge.target_node_name === 'removedCall')).toBe(false);
      expect(fileEdges.some((edge) => edge.target_node_name === 'goneCall')).toBe(false);
      expect(fileEdges.some((edge) => edge.target_node_name === 'newCall')).toBe(true);
      expect(fileEdges.some((edge) => edge.target_node_name === 'addedCall')).toBe(true);
      expect(fileEdges.some((edge) => edge.target_node_name === 'obsoleteTarget')).toBe(false);
    } finally {
      fixture.close();
    }
  });

  it('keeps the last good graph when chunking or graph extraction fails', async () => {
    const fixture = createFixture(`function keep() {
  existingCall();
}
`);
    const { db, dispatcher, filePath, projectPath } = fixture;

    try {
      expect((await dispatcher.dispatch('run-1', 1)).files_processed).toBe(1);
      const readGraph = () => ({
        nodes: rows(db,
          `SELECT node_id, symbol_name, chunk_id FROM graph_nodes
           WHERE project_path = ? AND file_path = ? ORDER BY node_id`,
          projectPath,
          filePath),
        edges: rows(db,
          `SELECT edge_id, source_node_id, target_node_name FROM graph_edges
           WHERE project_path = ? AND source_node_id IN (
             SELECT node_id FROM graph_nodes WHERE project_path = ? AND file_path = ?
           ) ORDER BY edge_id`,
          projectPath,
          projectPath,
          filePath),
      });
      const lastGoodGraph = readGraph();

      fs.writeFileSync(filePath, `function keep() {
  changedCall();
}
`);
      fixture.fingerprints.updateStatus(projectPath, filePath, 'pending_parse');
      const extractionFailure = createSourceFileMock
        .mockImplementationOnce(() => { throw new Error('synthetic parser failure'); });
      const failedExtraction = await dispatcher.dispatch('run-1', 1);
      expect(failedExtraction.files_errored).toBe(1);
      expect(readGraph()).toEqual(lastGoodGraph);

      const parseFailure = vi.spyOn(AstChunker.prototype, 'chunkContent')
        .mockImplementationOnce(() => { throw new Error('synthetic chunking failure'); });
      const failedChunking = await dispatcher.dispatch('run-1', 1);
      parseFailure.mockRestore();
      expect(failedChunking.files_errored).toBe(1);
      expect(readGraph()).toEqual(lastGoodGraph);
    } finally {
      fixture.close();
    }
  });
});
