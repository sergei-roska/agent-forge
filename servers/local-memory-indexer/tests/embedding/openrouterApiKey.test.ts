import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveOpenRouterApiKey, resolveOpenRouterApiKeySource } from '../../src/indexer/embedding/openrouterApiKey.js';

const ENV_KEYS = ['OPENROUTER_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY_FILE', 'HOME'] as const;

describe('OpenRouter API key resolution', () => {
  let fakeHome: string;
  let saved: Record<string, string | undefined>;

  const configKeyPath = () => path.join(fakeHome, '.config', 'agent-forge', 'openrouter.key');
  const legacyKeyPath = () => path.join(fakeHome, '.openrouter_api_key');

  function writeKey(file: string, contents: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }

  beforeEach(() => {
    saved = {};
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    for (const k of ENV_KEYS) delete process.env[k];

    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'lmi-home-'));
    process.env['HOME'] = fakeHome;
  });

  afterEach(() => {
    fs.rmSync(fakeHome, { recursive: true, force: true });
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k]!;
    }
  });

  it('reads ~/.config/agent-forge/openrouter.key', () => {
    writeKey(configKeyPath(), 'KEY-FROM-CONFIG\n');
    expect(resolveOpenRouterApiKey()).toBe('KEY-FROM-CONFIG');
    expect(resolveOpenRouterApiKeySource()).toBe(configKeyPath());
  });

  it('reads ~/.openrouter_api_key when it is the only one', () => {
    writeKey(legacyKeyPath(), 'KEY-FROM-DOTFILE\n');
    expect(resolveOpenRouterApiKey()).toBe('KEY-FROM-DOTFILE');
  });

  it('prefers the config path over the dotfile', () => {
    writeKey(configKeyPath(), 'REAL-KEY\n');
    writeKey(legacyKeyPath(), 'DECOY\n');
    expect(resolveOpenRouterApiKey()).toBe('REAL-KEY');
  });

  it('honours OPENROUTER_API_KEY_FILE above defaults', () => {
    const custom = path.join(fakeHome, 'elsewhere', 'my.key');
    writeKey(custom, 'KEY-FROM-EXPLICIT-PATH\n');
    writeKey(configKeyPath(), 'REAL-KEY\n');
    process.env['OPENROUTER_API_KEY_FILE'] = custom;
    expect(resolveOpenRouterApiKey()).toBe('KEY-FROM-EXPLICIT-PATH');
  });

  it('lets environment variables win over every file', () => {
    writeKey(configKeyPath(), 'REAL-KEY\n');
    process.env['OPENROUTER_API_KEY'] = 'KEY-FROM-ENV';
    expect(resolveOpenRouterApiKey()).toBe('KEY-FROM-ENV');
    expect(resolveOpenRouterApiKeySource()).toBe('env');
  });

  it('skips comments and blank lines', () => {
    writeKey(configKeyPath(), '# comment\n\n  KEY-AFTER-COMMENT  \n');
    expect(resolveOpenRouterApiKey()).toBe('KEY-AFTER-COMMENT');
  });

  it('returns undefined when nothing is configured', () => {
    expect(resolveOpenRouterApiKey()).toBeUndefined();
    expect(resolveOpenRouterApiKeySource()).toBeUndefined();
  });
});
