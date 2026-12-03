import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

function readKeyring(): string | undefined {
  const result = spawnSync('secret-tool', ['lookup', 'application', 'agent-forge', 'credential', 'openrouter-api-key'], {
    encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
  });
  return result.status === 0 ? result.stdout.trim() || undefined : undefined;
}

function candidatePaths(): string[] {
  const explicit = process.env['OPENROUTER_API_KEY_FILE']?.trim();
  const home = homedir();
  return [
    ...(explicit ? [explicit] : []),
    join(home, '.config', 'agent-forge', 'openrouter.key'),
    join(home, '.config', 'agent-forge', 'openai.key'),
    join(home, '.openrouter_api_key'),
  ];
}

function readKeyFile(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const lines = readFileSync(path, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#'));
    return lines[0] || undefined;
  } catch {
    return undefined;
  }
}

/**
 * OpenRouter API key resolution.
 *
 * Order: OPENROUTER_API_KEY / OPENAI_API_KEY env vars, keyring, then candidate key files
 * (~/.config/agent-forge/openrouter.key, etc.).
 */
export function resolveOpenRouterApiKey(): string | undefined {
  const envKey = process.env['OPENROUTER_API_KEY'] ?? process.env['OPENAI_API_KEY'];
  if (envKey && envKey.trim().length > 0) return envKey.trim();

  const keyringKey = readKeyring();
  if (keyringKey) return keyringKey;

  for (const path of candidatePaths()) {
    const key = readKeyFile(path);
    if (key) return key;
  }

  return undefined;
}

/** Which file or env the key came from, for diagnostics. */
export function resolveOpenRouterApiKeySource(): string | undefined {
  const envKey = process.env['OPENROUTER_API_KEY'] ?? process.env['OPENAI_API_KEY'];
  if (envKey && envKey.trim().length > 0) return 'env';
  if (readKeyring()) return 'keyring';
  for (const path of candidatePaths()) {
    if (readKeyFile(path)) return path;
  }
  return undefined;
}
