import { createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import type { SandboxConfig, SandboxTarget } from './config.js';

export async function resolveProjectRoot(input: string): Promise<string> {
  if (!input || !isAbsolute(input)) {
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

/** Stable, non-secret fingerprint for a target descriptor. */
export function targetFingerprint(target: SandboxTarget): string {
  const descriptor = [target.id, target.class, target.uri ?? '', target.database_key ?? ''].join('|');
  return createHash('sha256').update(descriptor).digest('hex').slice(0, 32);
}

export interface GateDecision {
  ok: boolean;
  target?: SandboxTarget;
  fingerprint?: string;
  code?: 'SANDBOX_DISABLED' | 'TARGET_NOT_ALLOWLISTED' | 'TARGET_CLASS_PROHIBITED';
  message?: string;
}

/** Resolve a target id against the allowlist and reject shared/production classes. */
export function resolveTarget(config: SandboxConfig, targetId: string): GateDecision {
  const target = config.allowed_targets.find((t) => t.id === targetId);
  if (!target) {
    return {
      ok: false,
      code: 'TARGET_NOT_ALLOWLISTED',
      message: `Target '${targetId}' is not present in allowed_targets.`,
    };
  }
  if (target.class === 'shared' || target.class === 'production') {
    return {
      ok: false,
      target,
      fingerprint: targetFingerprint(target),
      code: 'TARGET_CLASS_PROHIBITED',
      message: `Target '${targetId}' is class '${target.class}'. Only local/disposable targets are eligible.`,
    };
  }
  return { ok: true, target, fingerprint: targetFingerprint(target) };
}

/**
 * The hard gate for mutation tools (create/restore/destroy disposable clone). Requires
 * enabled:true AND an allowlisted, eligible target. This is a refusal, not a warning.
 */
export function requireMutationGate(config: SandboxConfig, targetId: string): GateDecision {
  if (!config.enabled) {
    return {
      ok: false,
      code: 'SANDBOX_DISABLED',
      message:
        'drupal-sandbox mutation tools are disabled. Set enabled:true in .drupal-sandbox.json (a separate, explicit decision) to allow disposable-clone mutations.',
    };
  }
  return resolveTarget(config, targetId);
}
