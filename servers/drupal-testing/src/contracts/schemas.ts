import { z } from 'zod';
import { QUALITY_CHECKS } from '../runtime/quality.js';
import { TEST_LEVELS } from './types.js';

export const ProjectRootField = z.string().min(1).describe(
  'Absolute path to the Drupal project root. Required for every drupal-testing tool.',
);

export const ExecutorField = z.enum(['auto', 'local', 'lando', 'ddev']).optional().default('auto');

export const InspectEnvironmentSchema = z.object({
  project_root: ProjectRootField,
  executor: ExecutorField,
});

export const DiscoverTestsSchema = z.object({
  project_root: ProjectRootField,
  include_contrib: z.boolean().optional().default(false),
  levels: z.array(z.enum(TEST_LEVELS)).optional(),
  module: z.string().optional(),
  limit: z.number().int().min(1).max(5_000).optional().default(500),
});

const ChangedLineRangeSchema = z.object({
  start: z.number().int().min(1),
  end: z.number().int().min(1),
}).refine((value) => value.end >= value.start, {
  message: 'end must be greater than or equal to start',
});

const ChangesetItemSchema = z.object({
  path: z.string().min(1),
  status: z.string().optional(),
  surfaces: z.array(z.string()).optional().default([]),
  changed_symbols: z.array(z.string()).optional().default([]),
  changed_lines: z.array(ChangedLineRangeSchema).optional().default([]),
});

const ReferenceEdgeSchema = z.object({
  source: z.string().min(1),
  target: z.string().min(1),
  edge_type: z.string().min(1),
  confidence: z.number().min(0).max(1).optional(),
  evidence: z.string().optional(),
});

export const SelectTestsSchema = z.object({
  project_root: ProjectRootField,
  changeset: z.array(ChangesetItemSchema).min(1),
  reference_edges: z.array(ReferenceEdgeSchema).optional().default([]),
  include_contrib: z.boolean().optional().default(false),
  discovery_limit: z.number().int().min(1).max(5_000).optional().default(1_000),
});

const RequirementSchema = z.object({
  id: z.string().min(1),
  revision: z.number().int().min(1),
  source: z.string().min(1),
  expected_behavior: z.string().min(1),
  actor: z.string().optional(),
});

export const ScaffoldSkeletonSchema = z.object({
  project_root: ProjectRootField,
  requirement: RequirementSchema,
  level: z.enum(TEST_LEVELS),
  module_name: z.string().min(1),
  class_name: z.string().min(1),
  modules: z.array(z.string()).optional().default([]),
  dependencies: z.array(z.string()).optional().default([]),
  mocks: z.array(z.string()).optional().default([]),
  write: z.boolean().optional().default(false),
  output_path: z.string().optional(),
  overwrite: z.boolean().optional().default(false),
}).refine((value) => !value.write || Boolean(value.output_path), {
  message: 'output_path is required when write=true',
  path: ['output_path'],
});

export const ScaffoldFixturesSchema = z.object({
  project_root: ProjectRootField,
  entity_type: z.string().min(1),
  bundle: z.string().optional(),
  fields: z.record(z.string(), z.unknown()).optional().default({}),
  account: z.object({
    roles: z.array(z.string()).optional().default([]),
    permissions: z.array(z.string()).optional().default([]),
    values: z.record(z.string(), z.unknown()).optional().default({}),
  }).optional(),
  content_model_evidence: z.array(z.record(z.string(), z.unknown())).optional().default([]),
  unresolved_dependencies: z.array(z.string()).optional().default([]),
});

export const RunTestSchema = z.object({
  project_root: ProjectRootField,
  executor: ExecutorField,
  test_level: z.enum(TEST_LEVELS),
  test_path: z.string().optional(),
  filter: z.string().optional(),
  testsuite: z.string().optional(),
  group: z.string().optional(),
  configuration: z.string().optional(),
  package_script: z.string().optional(),
  validation_run_id: z.string().optional(),
  timeout_ms: z.number().int().min(1_000).max(3_600_000).optional(),
});

export const RunQualityChecksSchema = z.object({
  project_root: ProjectRootField,
  executor: ExecutorField,
  checks: z.array(z.enum(QUALITY_CHECKS)).min(1),
  paths: z.array(z.string()).optional().default([]),
  changed_lines: z.array(z.object({
    path: z.string().min(1),
    ranges: z.array(ChangedLineRangeSchema),
  })).optional().default([]),
  allow_network: z.boolean().optional().default(false),
  validation_run_id: z.string().optional(),
  timeout_ms: z.number().int().min(1_000).max(3_600_000).optional(),
});

export const CollectArtifactsSchema = z.object({
  project_root: ProjectRootField,
  test_run_id: z.string().min(1),
  include_output: z.boolean().optional().default(false),
  max_chars: z.number().int().min(100).max(100_000).optional().default(10_000),
});
