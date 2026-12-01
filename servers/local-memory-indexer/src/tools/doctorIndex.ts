import type { ToolDefinition } from '../mcp/runtime.js';
import { ok, err } from '../mcp/envelope.js';
import { ErrorCode, IndexerError, LeaseLostError } from '../errors/codes.js';
import { doctorIndexInputShape, DoctorIndexInputSchema } from '../contracts/doctorIndex.schema.js';
import { validateProjectPath } from './validatePath.js';
import { openDb } from '../storage/sqlite.js';
import { IndexerDoctor } from '../health/doctor.js';
import { ConcurrencyLock } from '../indexer/ConcurrencyLock.js';
import { randomUUID } from 'node:crypto';
import { LOCK_TTL_MS } from '../constants.js';
import { resolveProjectIdentity } from '@agent-forge/local-memory-shared';

export function makeDoctorIndexTool(): ToolDefinition {
  return {
    name: 'doctor_index',
    description:
      'WRITE-capable index doctor (SQLite/LanceDB/FTS/fingerprints); auto_fix repairs safe issues. Use for repair. Do NOT confuse with local-memory-search:doctor_index (read-only, auto_fix no-op).',
    inputSchema: doctorIndexInputShape,

    handler: async (rawArgs) => {
      const parsed = DoctorIndexInputSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return err(ErrorCode.PROJECT_PATH_REQUIRED, parsed.error.issues[0]?.message ?? 'Invalid input.');
      }
      const { project_path, auto_fix } = parsed.data;

      const pathErr = validateProjectPath(project_path);
      if (pathErr) return pathErr;

      const lock = auto_fix ? new ConcurrencyLock() : undefined;
      const ownerId = auto_fix ? `doctor:${randomUUID()}` : undefined;
      let heartbeat: NodeJS.Timeout | undefined;
      let leaseLoss: LeaseLostError | undefined;
      const assertLease = () => {
        if (!lock || !ownerId) return;
        if (leaseLoss) throw leaseLoss;
        try {
          if (!lock.heartbeat(project_path, ownerId)) {
            leaseLoss = new LeaseLostError(`Doctor repair lease ${ownerId} was lost; stopping before further writes.`, {
              owner_id: ownerId,
            });
            throw leaseLoss;
          }
        } catch (err) {
          if (err instanceof LeaseLostError) throw err;
          leaseLoss = new LeaseLostError(`Doctor repair lease ${ownerId} could not be renewed; stopping before further writes.`, {
            owner_id: ownerId,
            cause: err instanceof Error ? err.message : String(err),
          });
          throw leaseLoss;
        }
      };
      if (lock && ownerId) {
        const lease = lock.reserve(project_path, ownerId);
        if (!lease.acquired) {
          return err(
            ErrorCode.CONCURRENT_INDEXING_REJECTED,
            `Cannot repair index while project lease is owned by ${lease.existing_run_id}.`,
            { owner_id: lease.existing_run_id, lock_age_seconds: lease.lock_age_seconds },
          );
        }
        heartbeat = setInterval(() => {
          try { assertLease(); } catch { /* latch lease loss for the active repair */ }
        }, Math.max(1000, Math.floor(LOCK_TTL_MS / 3)));
        heartbeat.unref();
      }

      let db: ReturnType<typeof openDb> | undefined;
      let storageProjectPath = project_path;
      try {
        assertLease();
        storageProjectPath = resolveProjectIdentity(project_path);
        assertLease();
        db = openDb(storageProjectPath);
        assertLease();
        const doctor = new IndexerDoctor(db);
        const result = await doctor.run(storageProjectPath, auto_fix, assertLease);

        const summary = result.healthy
          ? `Index healthy for "${project_path}" (${result.checks.length} checks passed).`
          : result.auto_fixed.length > 0
            ? `Fixed ${result.auto_fixed.length} issue(s); ${result.issues.length} remaining for "${project_path}".`
            : `${result.issues.length} issue(s) found for "${project_path}".`;

        return ok(summary, result, result.suggested_actions.length ? result.suggested_actions : undefined);
      } catch (e) {
        if (e instanceof IndexerError) return err(e.code, e.message, e.details);
        return err('INTERNAL_ERROR', e instanceof Error ? e.message : String(e));
      } finally {
        db?.close();
        if (heartbeat) clearInterval(heartbeat);
        if (lock && ownerId) lock.release(project_path, ownerId);
      }
    },
  };
}
