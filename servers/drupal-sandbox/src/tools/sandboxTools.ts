import { randomUUID } from 'node:crypto';
import { buildEnvelope, type ToolDefinition } from '@agent-forge/mcp-core';
import { loadSandboxConfig } from '../config.js';
import {
  CreateDisposableCloneSchema,
  CreateSnapshotSchema,
  DestroyDisposableCloneSchema,
  InspectSandboxStateSchema,
  RestoreDisposableCloneSchema,
} from '../contracts/schemas.js';
import { SandboxDriver } from '../driver.js';
import { requireMutationGate, resolveProjectRoot, resolveTarget } from '../safety.js';
import { SandboxStateStore, isExpired, type SandboxRecord, type SnapshotRecord } from '../state.js';

function gateEnvelope(summary: string, payload: Record<string, unknown>, warning: string) {
  return buildEnvelope({ summary, data: [payload], source: 'database', warnings: [warning] });
}

export const sandboxTools: ToolDefinition[] = [
  {
    name: 'create_snapshot',
    description:
      'Write an opaque, gzipped database dump of an allowlisted local/disposable target to the protected artifact area. Never returns or reads SQL contents. Available without the mutation gate because it does not mutate a live clone, but shared/production targets are always rejected.',
    inputSchema: CreateSnapshotSchema.shape,
    handler: async (args: any) => {
      const projectRoot = await resolveProjectRoot(args.project_root);
      const config = await loadSandboxConfig(projectRoot);
      const decision = resolveTarget(config, args.target);
      if (!decision.ok || !decision.target) {
        return gateEnvelope(
          `Snapshot refused: ${decision.code}`,
          { status: decision.code, target: args.target },
          decision.message ?? 'Target not eligible.',
        );
      }

      const store = new SandboxStateStore(projectRoot, config.artifact_dir);
      await store.ensureDirs();
      const snapshotId = `snap_${randomUUID().slice(0, 12)}`;
      const dumpPath = store.dumpPathFor(snapshotId);
      const driver = new SandboxDriver(projectRoot);
      const dump = await driver.dumpToArtifact(dumpPath, decision.target.database_key);
      if (!dump.ok) {
        return gateEnvelope(
          'Snapshot failed',
          { status: 'DRIVER_ERROR', target: args.target },
          dump.detail,
        );
      }

      const record: SnapshotRecord = {
        kind: 'snapshot',
        snapshot_id: snapshotId,
        target_id: decision.target.id,
        target_fingerprint: decision.fingerprint!,
        dump_path: driver.relativeArtifact(dumpPath),
        label: args.label,
        created_at: new Date().toISOString(),
        retention_days: config.retention_days,
        owner: 'drupal-sandbox',
      };
      await store.writeSnapshot(record);

      return buildEnvelope({
        summary: `Created opaque snapshot ${snapshotId} for target '${decision.target.id}'.`,
        data: [{ ...record, dump_bytes: dump.bytes }],
        source: 'database',
      });
    },
  },
  {
    name: 'create_disposable_clone',
    description:
      'Create an isolated disposable clone identified by sandbox_id. HARD-gated: refuses unless .drupal-sandbox.json sets enabled:true AND the target is allowlisted and local/disposable class. Seeds from an existing snapshot or a fresh baseline.',
    inputSchema: CreateDisposableCloneSchema.shape,
    handler: async (args: any) => {
      const projectRoot = await resolveProjectRoot(args.project_root);
      const config = await loadSandboxConfig(projectRoot);
      const gate = requireMutationGate(config, args.target);
      if (!gate.ok || !gate.target) {
        return gateEnvelope(
          `create_disposable_clone refused: ${gate.code}`,
          { status: gate.code, target: args.target },
          gate.message ?? 'Mutation gate closed.',
        );
      }
      if (!gate.target.database_key) {
        return gateEnvelope(
          'create_disposable_clone unsupported',
          { status: 'DRIVER_UNSUPPORTED', target: args.target },
          'Target has no database_key; an isolated clone requires a dedicated disposable database connection.',
        );
      }

      const store = new SandboxStateStore(projectRoot, config.artifact_dir);
      await store.ensureDirs();
      const driver = new SandboxDriver(projectRoot);

      // Resolve or create the baseline snapshot.
      let baselineId = args.from_snapshot_id as string | undefined;
      if (baselineId) {
        const existing = await store.getSnapshot(baselineId);
        if (!existing || existing.owner !== 'drupal-sandbox') {
          return gateEnvelope(
            'create_disposable_clone refused',
            { status: 'SNAPSHOT_NOT_OWNED', snapshot_id: baselineId },
            'from_snapshot_id is not a snapshot created by this sandbox service.',
          );
        }
      } else {
        baselineId = `snap_${randomUUID().slice(0, 12)}`;
        const dumpPath = store.dumpPathFor(baselineId);
        // Baseline dump is taken from the source (default) connection, then materialized
        // into the disposable database key below.
        const dump = await driver.dumpToArtifact(dumpPath, undefined);
        if (!dump.ok) {
          return gateEnvelope('create_disposable_clone failed', { status: 'DRIVER_ERROR' }, dump.detail);
        }
        await store.writeSnapshot({
          kind: 'snapshot',
          snapshot_id: baselineId,
          target_id: gate.target.id,
          target_fingerprint: gate.fingerprint!,
          dump_path: driver.relativeArtifact(dumpPath),
          label: 'baseline for clone',
          created_at: new Date().toISOString(),
          retention_days: config.retention_days,
          owner: 'drupal-sandbox',
        });
      }

      // Materialize the clone into the disposable database key.
      const dumpAbs = store.dumpPathFor(baselineId);
      const restore = await driver.restoreFromArtifact(dumpAbs, gate.target.database_key);
      if (!restore.ok) {
        return gateEnvelope('create_disposable_clone failed', { status: 'DRIVER_ERROR' }, restore.detail);
      }

      const sandboxId = (args.sandbox_id as string) || `sbx_${randomUUID().slice(0, 12)}`;
      const now = new Date().toISOString();
      const record: SandboxRecord = {
        kind: 'sandbox',
        sandbox_id: sandboxId,
        target_id: gate.target.id,
        target_fingerprint: gate.fingerprint!,
        database_key: gate.target.database_key,
        baseline_snapshot_id: baselineId,
        created_at: now,
        updated_at: now,
        retention_days: config.retention_days,
        status: 'active',
        owner: 'drupal-sandbox',
      };
      await store.writeSandbox(record);

      return buildEnvelope({
        summary: `Created disposable clone ${sandboxId} (target '${gate.target.id}').`,
        data: [{ ...record, driver_detail: restore.detail }],
        source: 'database',
      });
    },
  },
  {
    name: 'restore_disposable_clone',
    description:
      'Restore a disposable clone from a snapshot. HARD-gated. Only restores a sandbox and snapshot both created and fingerprinted by this sandbox service.',
    inputSchema: RestoreDisposableCloneSchema.shape,
    handler: async (args: any) => {
      const projectRoot = await resolveProjectRoot(args.project_root);
      const config = await loadSandboxConfig(projectRoot);
      const store = new SandboxStateStore(projectRoot, config.artifact_dir);
      const sandbox = await store.getSandbox(args.sandbox_id);
      if (!sandbox || sandbox.owner !== 'drupal-sandbox') {
        return gateEnvelope(
          'restore refused',
          { status: 'SANDBOX_NOT_OWNED', sandbox_id: args.sandbox_id },
          'Sandbox id is not owned by this sandbox service.',
        );
      }
      const gate = requireMutationGate(config, sandbox.target_id);
      if (!gate.ok || !gate.target) {
        return gateEnvelope(
          `restore refused: ${gate.code}`,
          { status: gate.code, target: sandbox.target_id },
          gate.message ?? 'Mutation gate closed.',
        );
      }
      if (gate.fingerprint !== sandbox.target_fingerprint) {
        return gateEnvelope(
          'restore refused',
          { status: 'FINGERPRINT_MISMATCH', sandbox_id: args.sandbox_id },
          'Target fingerprint no longer matches the sandbox; refusing to restore.',
        );
      }
      const snapshot = await store.getSnapshot(args.snapshot_id);
      if (!snapshot || snapshot.owner !== 'drupal-sandbox' || snapshot.target_fingerprint !== sandbox.target_fingerprint) {
        return gateEnvelope(
          'restore refused',
          { status: 'SNAPSHOT_NOT_OWNED', snapshot_id: args.snapshot_id },
          'Snapshot is not owned by this service or does not match the sandbox target.',
        );
      }

      const driver = new SandboxDriver(projectRoot);
      const result = await driver.restoreFromArtifact(store.dumpPathFor(snapshot.snapshot_id), sandbox.database_key ?? '');
      if (!result.ok) {
        return gateEnvelope('restore failed', { status: 'DRIVER_ERROR', sandbox_id: args.sandbox_id }, result.detail);
      }
      sandbox.updated_at = new Date().toISOString();
      await store.writeSandbox(sandbox);
      return buildEnvelope({
        summary: `Restored sandbox ${sandbox.sandbox_id} from snapshot ${snapshot.snapshot_id}.`,
        data: [{ ...sandbox, driver_detail: result.detail }],
        source: 'database',
      });
    },
  },
  {
    name: 'destroy_disposable_clone',
    description:
      'Destroy a disposable clone. HARD-gated and requires explicit target confirmation (confirm_target must equal the sandbox target fingerprint). Only removes clones owned by this service.',
    inputSchema: DestroyDisposableCloneSchema.shape,
    handler: async (args: any) => {
      const projectRoot = await resolveProjectRoot(args.project_root);
      const config = await loadSandboxConfig(projectRoot);
      const store = new SandboxStateStore(projectRoot, config.artifact_dir);
      const sandbox = await store.getSandbox(args.sandbox_id);
      if (!sandbox || sandbox.owner !== 'drupal-sandbox') {
        return gateEnvelope(
          'destroy refused',
          { status: 'SANDBOX_NOT_OWNED', sandbox_id: args.sandbox_id },
          'Sandbox id is not owned by this sandbox service.',
        );
      }
      const gate = requireMutationGate(config, sandbox.target_id);
      if (!gate.ok || !gate.target) {
        return gateEnvelope(
          `destroy refused: ${gate.code}`,
          { status: gate.code, target: sandbox.target_id },
          gate.message ?? 'Mutation gate closed.',
        );
      }
      if (args.confirm_target !== sandbox.target_fingerprint) {
        return gateEnvelope(
          'destroy refused',
          { status: 'CONFIRMATION_REQUIRED', sandbox_id: args.sandbox_id, expected: sandbox.target_fingerprint },
          'confirm_target must equal the sandbox target fingerprint (see inspect_sandbox_state).',
        );
      }

      const driver = new SandboxDriver(projectRoot);
      const result = await driver.dropDisposable(sandbox.database_key ?? '');
      if (!result.ok) {
        return gateEnvelope('destroy failed', { status: 'DRIVER_ERROR', sandbox_id: args.sandbox_id }, result.detail);
      }
      sandbox.status = 'destroyed';
      sandbox.updated_at = new Date().toISOString();
      await store.writeSandbox(sandbox);
      return buildEnvelope({
        summary: `Destroyed disposable clone ${sandbox.sandbox_id}.`,
        data: [{ ...sandbox, driver_detail: result.detail }],
        source: 'database',
      });
    },
  },
  {
    name: 'inspect_sandbox_state',
    description:
      'Report ownership, target fingerprint, timestamps, retention, and restore eligibility for sandboxes and snapshots. Read-only; available without the mutation gate. Use before restore/destroy to get confirm_target fingerprint. Do NOT use for Drupal state API keys (→ debug_state_system) or site health (→ debug_runtime_health).',
    inputSchema: InspectSandboxStateSchema.shape,
    handler: async (args: any) => {
      const projectRoot = await resolveProjectRoot(args.project_root);
      const config = await loadSandboxConfig(projectRoot);
      const store = new SandboxStateStore(projectRoot, config.artifact_dir);
      const { sandboxes, snapshots } = await store.list();

      const decorateSnapshot = (s: SnapshotRecord) => ({
        ...s,
        expired: isExpired(s.created_at, s.retention_days),
      });
      const decorateSandbox = (s: SandboxRecord) => ({
        ...s,
        expired: isExpired(s.created_at, s.retention_days),
        restore_eligible: s.status === 'active' && snapshots.some((snap) => snap.target_fingerprint === s.target_fingerprint),
      });

      const filteredSandboxes = args.sandbox_id
        ? sandboxes.filter((s) => s.sandbox_id === args.sandbox_id)
        : sandboxes;

      return buildEnvelope({
        summary: `Sandbox state: ${filteredSandboxes.length} sandbox(es), ${snapshots.length} snapshot(s). enabled=${config.enabled}.`,
        data: [
          {
            enabled: config.enabled,
            artifact_dir: config.artifact_dir,
            allowed_targets: config.allowed_targets.map((t) => ({ id: t.id, class: t.class })),
            sandboxes: filteredSandboxes.map(decorateSandbox),
            snapshots: snapshots.map(decorateSnapshot),
          },
        ],
        source: 'database',
      });
    },
  },
];
