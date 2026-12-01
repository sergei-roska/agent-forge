import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_VECTOR_DIM, openChunksTable, openExistingChunksTable } from '../../src/storage/lancedb.js';
import { lanceDbDir } from '@agent-forge/local-memory-shared';

describe('LanceDB vector dimensions', () => {
  let projectDir = '';
  let dataRoot = '';
  const oldRoot = process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'];

  afterEach(() => {
    if (projectDir) fs.rmSync(projectDir, { recursive: true, force: true });
    if (dataRoot) fs.rmSync(dataRoot, { recursive: true, force: true });
    projectDir = '';
    dataRoot = '';
    if (oldRoot === undefined) delete process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'];
    else process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = oldRoot;
  });

  function setup(): void {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmi-dim-project-'));
    dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lmi-dim-data-'));
    process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = dataRoot;
  }

  it('uses the active OpenRouter default dimension', () => {
    expect(DEFAULT_VECTOR_DIM).toBe(4096);
  });

  it('does not create a table when opening an absent project for diagnostics', async () => {
    setup();
    expect(await openExistingChunksTable(projectDir)).toBeNull();
    expect(fs.existsSync(lanceDbDir(projectDir))).toBe(false);
  });

  it('rejects an empty existing table with a different physical vector dimension', async () => {
    setup();
    await openChunksTable(projectDir, 32);
    await expect(openChunksTable(projectDir, 64)).rejects.toThrow(/vector dimension 32.*requested dimension 64/i);
  });
});
