import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

/** Resolve the shared data root from environment (same logic in both servers). */
function getDataRoot(): string {
  return path.resolve(
    process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] ??
    `${homedir()}/.agent-forge/local-memory-search`,
  );
}

function canonicalProjectPath(projectPath: string): string {
  if (typeof projectPath !== 'string' || projectPath.includes('\0') || !path.isAbsolute(projectPath)) {
    throw new Error('project_path must be an absolute path without a null byte.');
  }
  if (projectPath.split(path.sep).includes('..')) {
    throw new Error('project_path must not contain traversal segments.');
  }
  return path.resolve(projectPath);
}

function legacySlug(projectPath: string): string {
  return projectPath
    .replace(/^\/+/, '')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 128);
}

/** Stable, collision-resistant project directory name shared between local-memory-indexer and local-memory-search. */
export function slugify(projectPath: string): string {
  const canonical = canonicalProjectPath(projectPath);
  const readable = legacySlug(canonical).slice(0, 48) || 'project';
  const digest = createHash('sha256').update(canonical, 'utf8').digest('hex');
  return `${readable}-${digest}`;
}

function resolveThroughExistingSymlinks(target: string): string {
  let prefix = path.resolve(target);
  const suffix: string[] = [];
  while (true) {
    try {
      fs.lstatSync(prefix);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const parent = path.dirname(prefix);
    if (parent === prefix) return path.resolve(target);
    suffix.unshift(path.basename(prefix));
    prefix = parent;
  }
  return path.resolve(fs.realpathSync(prefix), ...suffix);
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function checkedProjectDir(dataRoot: string, projectPath: string, dirname: string): string {
  const canonical = canonicalProjectPath(projectPath);
  if (typeof dataRoot !== 'string' || dataRoot.includes('\0') || !path.isAbsolute(dataRoot)) {
    throw new Error('Configured dataRoot must be an absolute path without a null byte.');
  }
  const configuredRoot = path.resolve(dataRoot);
  const rootReal = resolveThroughExistingSymlinks(configuredRoot);
  const candidate = path.join(configuredRoot, dirname);
  const candidateReal = resolveThroughExistingSymlinks(candidate);
  if (!isWithin(rootReal, candidateReal)) {
    throw new Error(`Project storage path escapes configured dataRoot for ${canonical}.`);
  }
  return candidate;
}

type StoredOwnerInspection =
  | { status: 'empty' }
  | { status: 'owner'; identity: string; canonical: string }
  | { status: 'ambiguous' };

/** Inspect an existing database without creating, migrating, or writing to it. */
function inspectStoredOwner(dbPath: string): StoredOwnerInspection {
  if (!fs.existsSync(dbPath)) return { status: 'empty' };

  let db: Database.Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    ).all() as { name: string }[];
    const owners = new Set<string>();
    let sawProjectPathTable = false;

    for (const { name } of tables) {
      const escaped = name.replaceAll('"', '""');
      const columns = db.prepare(`PRAGMA table_info("${escaped}")`).all() as { name: string }[];
      if (!columns.some((column) => column.name === 'project_path')) continue;
      sawProjectPathTable = true;
      const values = db.prepare(`SELECT DISTINCT project_path FROM "${escaped}"`).all() as { project_path: unknown }[];
      for (const row of values) {
        if (typeof row.project_path !== 'string' || row.project_path.trim() === '') return { status: 'ambiguous' };
        canonicalProjectPath(row.project_path);
        owners.add(row.project_path);
      }
    }

    if (!sawProjectPathTable || owners.size === 0) return { status: 'empty' };
    if (owners.size !== 1) return { status: 'ambiguous' };
    const identity = owners.values().next().value as string;
    return { status: 'owner', identity, canonical: canonicalProjectPath(identity) };
  } catch {
    return { status: 'ambiguous' };
  } finally {
    db?.close();
  }
}

type ProjectStorage = { root: string; identity: string };

function projectStorageFor(dataRoot: string, projectPath: string): ProjectStorage {
  const canonical = canonicalProjectPath(projectPath);
  const hashed = checkedProjectDir(dataRoot, canonical, slugify(canonical));
  const legacyName = legacySlug(canonical);
  let selected: string | undefined;
  let legacyIdentity: string | undefined;
  if (legacyName) {
    const legacy = checkedProjectDir(dataRoot, canonical, legacyName);
    if (legacy !== hashed && fs.existsSync(legacy)) {
      const dbPath = path.join(legacy, 'state.db');
      const resolvedDbPath = resolveThroughExistingSymlinks(dbPath);
      const rootReal = resolveThroughExistingSymlinks(path.resolve(dataRoot));
      if (!isWithin(rootReal, resolvedDbPath)) {
        throw new Error(`Legacy SQLite path escapes configured dataRoot at ${legacy}.`);
      }
      const ownership = inspectStoredOwner(dbPath);
      if (ownership.status === 'ambiguous' || ownership.status === 'empty') {
        throw new Error(
          `Cannot safely determine ownership of legacy project storage at ${legacy}. ` +
          'Preserve that directory and resolve its state.db project_path ownership manually; no data was changed.',
        );
      }
      // A previously-created hashed index wins once the legacy directory's ownership
      // has been checked, so a stale legacy copy cannot switch the active index back.
      if (ownership.canonical === canonical) legacyIdentity = ownership.identity;
      if (fs.existsSync(hashed)) selected = hashed;
      else if (ownership.canonical === canonical) selected = legacy;
    }
  }
  selected ??= hashed;

  if (selected === hashed) {
    const hashedDb = checkedStoragePath(dataRoot, path.join(hashed, 'state.db'), canonical);
    const ownership = inspectStoredOwner(hashedDb);
    if (ownership.status === 'ambiguous' || (ownership.status === 'owner' && ownership.canonical !== canonical)) {
      throw new Error(
        `Cannot safely determine ownership of hashed project storage at ${hashed}. ` +
        'Preserve that directory and resolve its state.db project_path ownership manually; no data was changed.',
      );
    }
    // Empty databases use the canonical identity. Existing rows retain their exact
    // identity so every SQL and LanceDB query addresses the same namespace.
    return { root: selected, identity: ownership.status === 'owner' ? ownership.identity : canonical };
  }

  return { root: selected, identity: legacyIdentity ?? canonical };
}

function checkedStoragePath(dataRoot: string, candidate: string, projectPath: string): string {
  const rootReal = resolveThroughExistingSymlinks(path.resolve(dataRoot));
  const candidateReal = resolveThroughExistingSymlinks(candidate);
  if (!isWithin(rootReal, candidateReal)) {
    throw new Error(`Project storage path escapes configured dataRoot for ${projectPath}.`);
  }
  return candidate;
}

/** Resolve a project directory under an explicit root (also used by fixture builders). */
export function projectDataRootAt(dataRoot: string, projectPath: string): string {
  return projectStorageFor(dataRoot, projectPath).root;
}

export function projectDataRoot(projectPath: string): string {
  return projectStorageFor(getDataRoot(), projectPath).root;
}

/** Resolve the exact project_path namespace stored in the selected index, read-only. */
export function resolveProjectIdentityAt(dataRoot: string, projectPath: string): string {
  return projectStorageFor(dataRoot, projectPath).identity;
}

export function resolveProjectIdentity(projectPath: string): string {
  return resolveProjectIdentityAt(getDataRoot(), projectPath);
}

export function sqliteDbPath(projectPath: string): string {
  const dataRoot = getDataRoot();
  return checkedStoragePath(dataRoot, path.join(projectStorageFor(dataRoot, projectPath).root, 'state.db'), projectPath);
}

export function lanceDbDir(projectPath: string): string {
  const dataRoot = getDataRoot();
  return checkedStoragePath(dataRoot, path.join(projectStorageFor(dataRoot, projectPath).root, 'lancedb'), projectPath);
}
