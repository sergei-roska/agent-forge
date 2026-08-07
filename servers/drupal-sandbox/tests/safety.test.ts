import { describe, it, expect } from 'vitest';
import { requireMutationGate, resolveTarget, targetFingerprint } from '../src/safety.js';
import type { SandboxConfig, SandboxTarget } from '../src/config.js';

const disposable: SandboxTarget = { id: 'ci-clone', class: 'disposable', database_key: 'sandbox' };
const local: SandboxTarget = { id: 'dev-local', class: 'local' };
const shared: SandboxTarget = { id: 'stage', class: 'shared' };
const production: SandboxTarget = { id: 'prod', class: 'production' };

function config(overrides: Partial<SandboxConfig> = {}): SandboxConfig {
  return {
    enabled: true,
    artifact_dir: '.agent-forge/artifacts/drupal-sandbox',
    retention_days: 7,
    allowed_targets: [disposable, local, shared, production],
    ...overrides,
  };
}

describe('requireMutationGate', () => {
  it('refuses every mutation while the sandbox is disabled, regardless of target', () => {
    const cfg = config({ enabled: false });
    const decision = requireMutationGate(cfg, 'ci-clone');
    expect(decision.ok).toBe(false);
    expect(decision.code).toBe('SANDBOX_DISABLED');
  });

  it('allows an allowlisted disposable target once enabled', () => {
    const decision = requireMutationGate(config(), 'ci-clone');
    expect(decision.ok).toBe(true);
    expect(decision.target?.id).toBe('ci-clone');
    expect(decision.fingerprint).toBeTruthy();
  });

  it('allows a local target once enabled', () => {
    const decision = requireMutationGate(config(), 'dev-local');
    expect(decision.ok).toBe(true);
  });
});

describe('resolveTarget', () => {
  it('rejects targets missing from the allowlist', () => {
    const decision = resolveTarget(config(), 'does-not-exist');
    expect(decision.ok).toBe(false);
    expect(decision.code).toBe('TARGET_NOT_ALLOWLISTED');
  });

  it('rejects shared-class targets even when allowlisted', () => {
    const decision = resolveTarget(config(), 'stage');
    expect(decision.ok).toBe(false);
    expect(decision.code).toBe('TARGET_CLASS_PROHIBITED');
  });

  it('rejects production-class targets even when allowlisted', () => {
    const decision = resolveTarget(config(), 'prod');
    expect(decision.ok).toBe(false);
    expect(decision.code).toBe('TARGET_CLASS_PROHIBITED');
  });
});

describe('targetFingerprint', () => {
  it('is stable for identical descriptors and differs across targets', () => {
    expect(targetFingerprint(disposable)).toBe(targetFingerprint({ ...disposable }));
    expect(targetFingerprint(disposable)).not.toBe(targetFingerprint(local));
  });
});
