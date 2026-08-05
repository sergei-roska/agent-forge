import { createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\b(BEARER\s+)[A-Za-z0-9._~+\/=-]+/gi, '$1[REDACTED]'],
  [/\b(password|passwd|pwd|token|secret|api[_-]?key)\s*[=:]\s*([^\s"'&]+)/gi, '$1=[REDACTED]'],
  [/(https?:\/\/[^:\s\/]+:)[^@\s\/]+@/gi, '$1[REDACTED]@'],
  [/(mysql|pgsql|postgres|sqlite):\/\/([^:\s\/]+):([^@\s\/]+)@/gi, '$1://$2:[REDACTED]@'],
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED_JWT]'],
];

export function redactSecrets(value: string): string {
  return SECRET_PATTERNS.reduce(
    (current, [pattern, replacement]) => current.replace(pattern, replacement),
    value,
  );
}

export async function resolveProjectRoot(input: string): Promise<string> {
  if (!isAbsolute(input)) {
    throw new Error('project_root must be an absolute path.');
  }
  const canonical = await realpath(input);
  const info = await stat(canonical);
  if (!info.isDirectory()) {
    throw new Error('project_root must resolve to a directory.');
  }
  return canonical;
}

export function resolveInside(root: string, candidate: string): string {
  const absolute = isAbsolute(candidate) ? resolve(candidate) : resolve(root, candidate);
  const rel = relative(root, absolute);
  if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
    throw new Error('Path escapes project_root: ' + candidate);
  }
  return absolute;
}

export async function resolveSafeWritePath(root: string, candidate: string): Promise<string> {
  const absolute = resolveInside(root, candidate);
  const canonicalRoot = await realpath(root);
  let ancestor = dirname(absolute);

  while (true) {
    try {
      const canonicalAncestor = await realpath(ancestor);
      const rel = relative(canonicalRoot, canonicalAncestor);
      if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
        throw new Error('Write path traverses a symlink outside project_root: ' + candidate);
      }
      return absolute;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = dirname(ancestor);
      if (parent === ancestor) {
        throw new Error('Cannot resolve a safe ancestor for write path: ' + candidate);
      }
      ancestor = parent;
    }
  }
}

export function normalizeRelativePath(root: string, candidate: string): string {
  return relative(root, resolveInside(root, candidate)).split('\\').join('/');
}

export function databaseFingerprint(connection: string): {
  fingerprint: string;
  descriptor: string;
} {
  try {
    const url = new URL(connection);
    const descriptor = [
      url.protocol.replace(':', ''),
      url.hostname || 'local',
      url.port || 'default',
      url.pathname.replace(/^\/+/, '') || 'default',
      url.username || 'default',
    ].join('|');
    return {
      fingerprint: createHash('sha256').update(descriptor).digest('hex'),
      descriptor: [
        url.protocol.replace(':', ''),
        url.hostname || 'local',
        url.port || 'default',
        url.pathname.replace(/^\/+/, '') || 'default',
        url.username || 'default',
      ].join(':'),
    };
  } catch {
    const descriptor = connection.replace(/:[^:@/\s]+@/, ':[REDACTED]@');
    return {
      fingerprint: createHash('sha256').update(descriptor).digest('hex'),
      descriptor: redactSecrets(descriptor),
    };
  }
}

export function boundedText(value: string, maxBytes: number): {
  text: string;
  truncated: boolean;
} {
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes <= maxBytes) return { text: value, truncated: false };
  const buffer = Buffer.from(value, 'utf8').subarray(0, maxBytes);
  return { text: buffer.toString('utf8') + '\n[output truncated]', truncated: true };
}

export function safeIdentifier(value: string, label: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    throw new Error(label + ' must contain only letters, digits, and underscores and cannot start with a digit.');
  }
  return value;
}
