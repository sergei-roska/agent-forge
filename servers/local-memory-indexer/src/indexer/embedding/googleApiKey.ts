import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Candidate key files, in order of precedence.
 *
 * `~/.config/agent-forge/gemini.key` is the intended home. The legacy
 * `~/.google_api_key` is checked last and only as a fallback: that filename is a
 * well-known secret-scanner target and has been observed being deleted by
 * something on this machine, so it must never take precedence over the real one.
 */
function candidatePaths(): string[] {
  const explicit = process.env['GOOGLE_API_KEY_FILE']?.trim();
  const home = homedir();
  return [
    ...(explicit ? [explicit] : []),
    join(home, '.config', 'agent-forge', 'gemini.key'),
    join(home, '.google_api_key'),
  ];
}

/** First non-empty, non-comment line of a key file, or undefined. */
function readKeyFile(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const lines = readFileSync(path, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#'));
    return lines[0] || undefined;
  } catch {
    return undefined; // unreadable → treat as absent
  }
}

/**
 * Resolves the Google API key for Gemini embedding operations.
 *
 * Order: GEMINI_API_KEY / GOOGLE_API_KEY env vars, then GOOGLE_API_KEY_FILE,
 * then ~/.config/agent-forge/gemini.key, then legacy ~/.google_api_key.
 */
export function resolveGoogleApiKey(): string | undefined {
  const envKey = process.env['GEMINI_API_KEY'] ?? process.env['GOOGLE_API_KEY'];
  if (envKey && envKey.trim().length > 0) return envKey.trim();

  for (const path of candidatePaths()) {
    const key = readKeyFile(path);
    if (key) return key;
  }

  return undefined;
}

/** Which file the key came from, for diagnostics. Never returns the key itself. */
export function resolveGoogleApiKeySource(): string | undefined {
  const envKey = process.env['GEMINI_API_KEY'] ?? process.env['GOOGLE_API_KEY'];
  if (envKey && envKey.trim().length > 0) return 'env';
  for (const path of candidatePaths()) {
    if (readKeyFile(path)) return path;
  }
  return undefined;
}
