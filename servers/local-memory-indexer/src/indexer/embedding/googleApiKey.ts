import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Resolves Google API Key for Gemini Embedding operations.
 * Checks process.env.GEMINI_API_KEY / process.env.GOOGLE_API_KEY first,
 * then falls back to reading ~/.google_api_key (ignoring comments and empty lines).
 */
export function resolveGoogleApiKey(): string | undefined {
  const envKey = process.env['GEMINI_API_KEY'] ?? process.env['GOOGLE_API_KEY'];
  if (envKey && envKey.trim().length > 0) {
    return envKey.trim();
  }

  const keyFilePath = join(homedir(), '.google_api_key');
  if (existsSync(keyFilePath)) {
    try {
      const content = readFileSync(keyFilePath, 'utf8');
      const lines = content
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith('#'));
      if (lines.length > 0 && lines[0]) {
        return lines[0];
      }
    } catch {
      // Ignore file read errors
    }
  }

  return undefined;
}
