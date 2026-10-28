import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const mocks = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock('@lancedb/lancedb', () => ({
  connect: (...args: unknown[]) => mocks.connect(...args),
}));

import { LeaseLostError } from '../../src/errors/codes.js';
import { openChunksTable } from '../../src/storage/lancedb.js';

describe('LanceDB table creation lease fence', () => {
  const originalDataRoot = process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'];
  let dataRoot: string | undefined;
  let projectDir: string | undefined;

  afterEach(() => {
    if (dataRoot) fs.rmSync(dataRoot, { recursive: true, force: true });
    if (projectDir) fs.rmSync(projectDir, { recursive: true, force: true });
    if (originalDataRoot === undefined) delete process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'];
    else process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = originalDataRoot;
    dataRoot = undefined;
    projectDir = undefined;
    vi.restoreAllMocks();
  });

  it('does not create a table when ownership is lost during table discovery', async () => {
    dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lmi-lancedb-lease-data-'));
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmi-lancedb-lease-project-'));
    process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = dataRoot;

    let finishTableNames!: (names: string[]) => void;
    const tableNames = vi.fn(() => new Promise<string[]>((resolve) => { finishTableNames = resolve; }));
    const createEmptyTable = vi.fn().mockResolvedValue({});
    mocks.connect.mockResolvedValue({ tableNames, createEmptyTable });
    let lost = false;
    const opening = openChunksTable(projectDir, 8, () => {
      if (lost) throw new LeaseLostError('test lease lost');
    });
    await vi.waitFor(() => expect(tableNames).toHaveBeenCalledOnce());
    lost = true;
    finishTableNames([]);

    await expect(opening).rejects.toBeInstanceOf(LeaseLostError);
    expect(createEmptyTable).not.toHaveBeenCalled();
  });
});
