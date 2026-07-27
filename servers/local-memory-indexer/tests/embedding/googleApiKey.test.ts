import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveGoogleApiKey, resolveGoogleApiKeySource } from '../../src/indexer/embedding/googleApiKey.js';

const ENV_KEYS = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_API_KEY_FILE', 'HOME'] as const;

describe('Google API key resolution', () => {
  let fakeHome: string;
  let saved: Record<string, string | undefined>;

  const configKeyPath = () => path.join(fakeHome, '.config', 'agent-forge', 'gemini.key');
  const legacyKeyPath = () => path.join(fakeHome, '.google_api_key');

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

  it('reads ~/.config/agent-forge/gemini.key', () => {
    writeKey(configKeyPath(), 'KEY-FROM-CONFIG\n');
    expect(resolveGoogleApiKey()).toBe('KEY-FROM-CONFIG');
    expect(resolveGoogleApiKeySource()).toBe(configKeyPath());
  });

  it('still reads the legacy ~/.google_api_key when it is the only one', () => {
    writeKey(legacyKeyPath(), 'KEY-FROM-LEGACY\n');
    expect(resolveGoogleApiKey()).toBe('KEY-FROM-LEGACY');
  });

  it('prefers the config path over the legacy file', () => {
    // The legacy filename is a decoy on this machine — it must never win.
    writeKey(configKeyPath(), 'REAL-KEY\n');
    writeKey(legacyKeyPath(), 'AIzaSyDECOY0000\n');
    expect(resolveGoogleApiKey()).toBe('REAL-KEY');
  });

  it('honours GOOGLE_API_KEY_FILE above both defaults', () => {
    const custom = path.join(fakeHome, 'elsewhere', 'my.key');
    writeKey(custom, 'KEY-FROM-EXPLICIT-PATH\n');
    writeKey(configKeyPath(), 'REAL-KEY\n');
    process.env['GOOGLE_API_KEY_FILE'] = custom;
    expect(resolveGoogleApiKey()).toBe('KEY-FROM-EXPLICIT-PATH');
  });

  it('lets environment variables win over every file', () => {
    writeKey(configKeyPath(), 'REAL-KEY\n');
    process.env['GEMINI_API_KEY'] = 'KEY-FROM-ENV';
    expect(resolveGoogleApiKey()).toBe('KEY-FROM-ENV');
    expect(resolveGoogleApiKeySource()).toBe('env');
  });

  it('skips comments and blank lines', () => {
    writeKey(configKeyPath(), '# comment\n\n  KEY-AFTER-COMMENT  \n');
    expect(resolveGoogleApiKey()).toBe('KEY-AFTER-COMMENT');
  });

  it('treats a comment-only file as absent and falls through', () => {
    writeKey(configKeyPath(), '# only a comment\n');
    writeKey(legacyKeyPath(), 'KEY-FROM-LEGACY\n');
    expect(resolveGoogleApiKey()).toBe('KEY-FROM-LEGACY');
  });

  it('returns undefined when nothing is configured', () => {
    expect(resolveGoogleApiKey()).toBeUndefined();
    expect(resolveGoogleApiKeySource()).toBeUndefined();
  });
});
