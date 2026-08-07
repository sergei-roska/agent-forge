import {
  buildEnvelope,
  type ToolDefinition,
} from '@agent-forge/mcp-core';
import { loadTestingConfig } from '../config.js';
import {
  CollectArtifactsSchema,
  DiscoverTestsSchema,
  InspectEnvironmentSchema,
  RunQualityChecksSchema,
  RunTestSchema,
  ScaffoldFixturesSchema,
  ScaffoldSkeletonSchema,
  SelectTestsSchema,
} from '../contracts/schemas.js';
import type {
  ChangesetItem,
  Executor,
  ReferenceEdge,
  TestLevel,
} from '../contracts/types.js';
import { ArtifactStore } from '../runtime/artifacts.js';
import { discoverTests } from '../runtime/discovery.js';
import { inspectEnvironment } from '../runtime/environment.js';
import { runQualityChecks, type QualityCheck } from '../runtime/quality.js';
import { executeTest } from '../runtime/runner.js';
import {
  scaffoldFixtureCode,
  scaffoldTestSkeleton,
  writeScaffold,
} from '../runtime/scaffolding.js';
import { selectTests } from '../runtime/selection.js';
import { resolveProjectRoot } from '../runtime/safety.js';

export const testingTools: ToolDefinition[] = [
  {
    name: 'inspect_test_environment',
    description:
      'Capability matrix for Unit/Kernel/Functional/JS + quality tools + safe test DB fingerprint. Returns exact missing prerequisites; does not infer a Drupal runtime rung. Use before run_test. Do NOT use as a Drupal site health summary (→ debug_environment_summary / debug_runtime_health).',
    inputSchema: InspectEnvironmentSchema.shape,
    handler: async (args: any) => {
      const projectRoot = await resolveProjectRoot(args.project_root);
      const config = await loadTestingConfig(projectRoot);
      const inspection = await inspectEnvironment(projectRoot, args.executor as Executor, config);
      return buildEnvelope({
        summary: 'Inspected ' + inspection.capabilities.length + ' independent test capabilities.',
        data: [inspection],
        source: 'mixed',
        warnings: inspection.warnings,
      });
    },
  },
  {
    name: 'discover_tests',
    description:
      'Discover PHPUnit and JavaScript tests with stable IDs, levels, groups, methods, and explicit module/path associations. Custom code is scanned by default; contrib is opt-in.',
    inputSchema: DiscoverTestsSchema.shape,
    handler: async (args: any) => {
      const projectRoot = await resolveProjectRoot(args.project_root);
      const result = await discoverTests(projectRoot, {
        include_contrib: args.include_contrib,
        levels: args.levels as TestLevel[] | undefined,
        module: args.module,
        limit: args.limit,
      });
      return buildEnvelope({
        summary: 'Discovered ' + result.tests.length + ' tests across ' + result.scanned_files + ' candidate files.',
        data: result.tests,
        total: result.tests.length,
        limit: args.limit,
        source: 'codebase',
        warnings: result.truncated ? ['Discovery results were truncated by limit.'] : undefined,
      });
    },
  },
  {
    name: 'select_tests_for_changeset',
    description:
      'Deterministic focused test selection from normalized changeset + optional reference_edges. Reports unsupported dynamic references and surfaces without known tests. Use AFTER classify_changeset (± trace_code_references). Do NOT use without changeset evidence and do not invent edges.',
    inputSchema: SelectTestsSchema.shape,
    handler: async (args: any) => {
      const projectRoot = await resolveProjectRoot(args.project_root);
      const discovery = await discoverTests(projectRoot, {
        include_contrib: args.include_contrib,
        limit: args.discovery_limit,
      });
      const result = selectTests(
        discovery.tests,
        args.changeset as ChangesetItem[],
        args.reference_edges as ReferenceEdge[],
      );
      const warnings = [
        ...(discovery.truncated ? ['Test discovery was truncated before selection.'] : []),
        ...(result.unsupported_dynamic_references.length
          ? ['Unsupported or low-confidence dynamic references limit selection completeness.']
          : []),
      ];
      return buildEnvelope({
        summary:
          'Selected ' + result.focused_tests.length + ' focused tests; '
          + result.affected_surfaces_without_tests.length + ' changed items have no known coverage.',
        data: [{
          ...result,
          discovery: {
            discovered_tests: discovery.tests.length,
            scanned_files: discovery.scanned_files,
            truncated: discovery.truncated,
          },
        }],
        source: 'codebase',
        warnings,
      });
    },
  },
  {
    name: 'scaffold_test_skeleton',
    description:
      'Generate a deterministic ledger-backed PHPUnit or JavaScript test skeleton. Preview is the default; writing requires write=true and an explicit project-scoped output_path.',
    inputSchema: ScaffoldSkeletonSchema.shape,
    handler: async (args: any) => {
      const projectRoot = await resolveProjectRoot(args.project_root);
      const proposal = scaffoldTestSkeleton({
        requirement: args.requirement,
        level: args.level,
        module_name: args.module_name,
        class_name: args.class_name,
        modules: args.modules,
        dependencies: args.dependencies,
        mocks: args.mocks,
      });
      let writtenPath: string | undefined;
      if (args.write) {
        writtenPath = await writeScaffold(
          projectRoot,
          args.output_path,
          proposal.proposed_content,
          args.overwrite,
        );
      }
      return buildEnvelope({
        summary: args.write
          ? 'Wrote reviewed test skeleton to the explicit project-scoped path.'
          : 'Generated test skeleton preview; no file was written.',
        data: [{
          ...proposal,
          write_performed: Boolean(writtenPath),
          ...(writtenPath ? { written_path: writtenPath } : {}),
        }],
        source: 'codebase',
        warnings: proposal.requires_human_review
          ? ['Generated scaffolding requires human review before execution.']
          : undefined,
      });
    },
  },
  {
    name: 'scaffold_test_fixtures',
    description:
      'Generate fixture code from normalized drupal-content-model evidence. This tool never calls another MCP server and never creates live Drupal content.',
    inputSchema: ScaffoldFixturesSchema.shape,
    handler: async (args: any) => {
      await resolveProjectRoot(args.project_root);
      const proposal = scaffoldFixtureCode({
        entity_type: args.entity_type,
        bundle: args.bundle,
        fields: args.fields,
        account: args.account,
        content_model_evidence: args.content_model_evidence,
        unresolved_dependencies: args.unresolved_dependencies,
      });
      return buildEnvelope({
        summary: 'Generated fixture code proposal without creating live content.',
        data: [proposal],
        source: 'mixed',
        warnings: proposal.requires_human_review
          ? ['Fixture proposal contains unresolved or unverified content-model dependencies.']
          : undefined,
      });
    },
  },
  {
    name: 'run_test',
    description:
      'Execute one allowlisted structured test target; returns technical outcome + test_run_id only. Use after scaffold/select. Do NOT use for VALID_RED/GREEN verdicts (→ skill dev-testcode) or quality analyzers (→ run_quality_checks).',
    inputSchema: RunTestSchema.shape,
    handler: async (args: any) => {
      const projectRoot = await resolveProjectRoot(args.project_root);
      const config = await loadTestingConfig(projectRoot);
      const manifest = await executeTest({
        projectRoot,
        config,
        requestedExecutor: args.executor,
        level: args.test_level,
        test_path: args.test_path,
        filter: args.filter,
        testsuite: args.testsuite,
        group: args.group,
        configuration: args.configuration,
        package_script: args.package_script,
        validation_run_id: args.validation_run_id,
        timeout_ms: args.timeout_ms,
      });
      return buildEnvelope({
        summary:
          'Test run ' + manifest.test_run_id + ' completed with technical outcome '
          + manifest.execution_outcome + '.',
        data: [manifest],
        source: 'mixed',
        warnings: manifest.warnings,
      });
    },
  },
  {
    name: 'run_quality_checks',
    description:
      'Allowlisted read-only quality analyzers (no autofix). Findings classified against caller-supplied changed_lines; unscoped findings remain explicit. Use for static findings scoped to changed_lines. Do NOT use for PHPUnit execution (→ run_test).',
    inputSchema: RunQualityChecksSchema.shape,
    handler: async (args: any) => {
      const projectRoot = await resolveProjectRoot(args.project_root);
      const config = await loadTestingConfig(projectRoot);
      const result = await runQualityChecks({
        projectRoot,
        config,
        requestedExecutor: args.executor,
        checks: args.checks as QualityCheck[],
        paths: args.paths,
        changedLines: args.changed_lines,
        allowNetwork: args.allow_network,
        validationRunId: args.validation_run_id,
        timeoutMs: args.timeout_ms,
      });
      return buildEnvelope({
        summary:
          'Completed ' + result.test_runs.length + ' quality runner executions; found '
          + result.new_or_changed_findings.length + ' new/changed findings.',
        data: [result],
        source: 'mixed',
        warnings: result.warnings,
      });
    },
  },
  {
    name: 'collect_test_artifacts',
    description:
      'Collect the bounded artifact manifest for exactly one test_run_id. Arbitrary artifact paths are not accepted; unavailable instrumentation sources are reported explicitly.',
    inputSchema: CollectArtifactsSchema.shape,
    handler: async (args: any) => {
      const projectRoot = await resolveProjectRoot(args.project_root);
      const config = await loadTestingConfig(projectRoot);
      const result = await new ArtifactStore(projectRoot, config).collect(
        args.test_run_id,
        args.include_output,
        args.max_chars,
      );
      return buildEnvelope({
        summary: 'Collected ' + result.artifacts.length + ' artifacts for ' + args.test_run_id + '.',
        data: [result],
        source: 'mixed',
        warnings: result.unavailable_sources,
      });
    },
  },
];
