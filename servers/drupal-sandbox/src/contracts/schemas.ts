import { z } from 'zod';

export const ProjectRootField = z
  .string()
  .min(1)
  .describe('Absolute path to the Drupal project root. Required for every drupal-sandbox tool.');

export const CreateSnapshotSchema = z.object({
  project_root: ProjectRootField,
  target: z.string().min(1).describe('Allowlisted target id from .drupal-sandbox.json (must be local/disposable class).'),
  label: z.string().optional().describe('Optional human label recorded on the snapshot metadata.'),
});

export const CreateDisposableCloneSchema = z.object({
  project_root: ProjectRootField,
  target: z.string().min(1).describe('Allowlisted disposable target id. HARD-gated: requires enabled:true.'),
  sandbox_id: z.string().optional().describe('Optional explicit sandbox id; generated when omitted.'),
  from_snapshot_id: z
    .string()
    .optional()
    .describe('Existing snapshot id to seed the clone. When omitted, a fresh baseline snapshot is taken.'),
});

export const RestoreDisposableCloneSchema = z.object({
  project_root: ProjectRootField,
  sandbox_id: z.string().min(1).describe('Sandbox id previously created by this service. HARD-gated.'),
  snapshot_id: z.string().min(1).describe('Snapshot id (owned by this service) to restore into the clone.'),
});

export const DestroyDisposableCloneSchema = z.object({
  project_root: ProjectRootField,
  sandbox_id: z.string().min(1).describe('Sandbox id to destroy. HARD-gated.'),
  confirm_target: z
    .string()
    .min(1)
    .describe('Explicit confirmation: must equal the sandbox target fingerprint (from inspect_sandbox_state).'),
});

export const InspectSandboxStateSchema = z.object({
  project_root: ProjectRootField,
  sandbox_id: z.string().optional().describe('Restrict to one sandbox id. Omit to list all sandboxes and snapshots.'),
});
