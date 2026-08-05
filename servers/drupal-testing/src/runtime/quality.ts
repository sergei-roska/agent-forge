import { access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { relative, resolve } from 'node:path';
import type { TestingConfig } from '../config.js';
import type {
  ChangedLineRange,
  CommandSpec,
  Executor,
  Finding,
  ResolvedExecutor,
} from '../contracts/types.js';
import { ArtifactStore } from './artifacts.js';
import { resolveExecutor } from './environment.js';
import {
  executeRecordedRun,
  wrapComposerCommand,
  wrapNodeExecutable,
  wrapPhpExecutable,
} from './runner.js';
import { normalizeRelativePath } from './safety.js';

export const QUALITY_CHECKS = [
  'phpcs',
  'phpstan',
  'drupal_check',
  'rector',
  'twig_cs',
  'eslint',
  'stylelint',
  'composer_validate',
  'composer_audit',
] as const;

export type QualityCheck = (typeof QUALITY_CHECKS)[number];

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function vendorBinary(projectRoot: string, name: string): Promise<string | undefined> {
  const path = resolve(projectRoot, 'vendor/bin', name);
  return await exists(path) ? path : undefined;
}

async function nodeBinary(projectRoot: string, name: string): Promise<string | undefined> {
  const path = resolve(projectRoot, 'node_modules/.bin', name);
  return await exists(path) ? path : undefined;
}

async function buildQualityCommand(args: {
  projectRoot: string;
  executor: ResolvedExecutor;
  check: QualityCheck;
  paths: string[];
  allowNetwork: boolean;
}): Promise<CommandSpec> {
  const paths = args.paths.map((path) => normalizeRelativePath(args.projectRoot, path));

  if (args.check === 'composer_validate') {
    return wrapComposerCommand(args.executor, args.projectRoot, ['validate', '--no-check-publish']);
  }
  if (args.check === 'composer_audit') {
    if (!args.allowNetwork) {
      throw new Error('composer_audit is network-sensitive and requires allow_network=true plus project policy approval.');
    }
    return wrapComposerCommand(args.executor, args.projectRoot, ['audit', '--locked']);
  }

  const phpTools: Record<string, { binary: string; args: string[] }> = {
    phpcs: { binary: 'phpcs', args: ['--report=json', ...paths] },
    phpstan: { binary: 'phpstan', args: ['analyse', '--error-format=json', ...paths] },
    drupal_check: { binary: 'drupal-check', args: [...paths] },
    rector: { binary: 'rector', args: ['process', '--dry-run', ...paths] },
    twig_cs: { binary: 'twig-cs-fixer', args: ['lint', ...paths] },
  };
  const phpTool = phpTools[args.check];
  if (phpTool) {
    const binary = await vendorBinary(args.projectRoot, phpTool.binary);
    if (!binary) throw new Error('Quality executable not found: vendor/bin/' + phpTool.binary);
    return wrapPhpExecutable(args.executor, args.projectRoot, binary, phpTool.args);
  }

  const nodeTools: Record<string, string> = {
    eslint: 'eslint',
    stylelint: 'stylelint',
  };
  const nodeTool = nodeTools[args.check];
  if (nodeTool) {
    const binary = await nodeBinary(args.projectRoot, nodeTool);
    if (!binary) throw new Error('Quality executable not found: node_modules/.bin/' + nodeTool);
    return wrapNodeExecutable(args.executor, args.projectRoot, binary, paths);
  }

  throw new Error('Unsupported quality check: ' + args.check);
}

function normalizeFindingPath(projectRoot: string, value: string): string {
  const normalized = value.split('\\').join('/');
  return normalized.startsWith(projectRoot.split('\\').join('/') + '/')
    ? normalized.slice(projectRoot.length + 1)
    : normalized.replace(/^\.\//, '');
}

function findingsFromJson(check: string, projectRoot: string, value: unknown): Finding[] {
  if (Array.isArray(value)) {
    const findings: Finding[] = [];
    for (const item of value) {
      if (item && typeof item === 'object' && Array.isArray((item as Record<string, unknown>).messages)) {
        const record = item as Record<string, unknown>;
        for (const message of record.messages as Array<Record<string, unknown>>) {
          findings.push({
            check,
            file_path: typeof record.filePath === 'string'
              ? normalizeFindingPath(projectRoot, record.filePath)
              : undefined,
            line: typeof message.line === 'number' ? message.line : undefined,
            column: typeof message.column === 'number' ? message.column : undefined,
            severity: message.severity === 1 ? 'warning' : 'error',
            message: String(message.message || 'Quality finding'),
          });
        }
      }
    }
    return findings;
  }

  if (!value || typeof value !== 'object') return [];
  const record = value as Record<string, unknown>;
  if (record.files && typeof record.files === 'object') {
    const findings: Finding[] = [];
    for (const [filePath, fileValue] of Object.entries(record.files as Record<string, unknown>)) {
      const fileRecord = fileValue as Record<string, unknown>;
      const messages = Array.isArray(fileRecord.messages) ? fileRecord.messages : [];
      for (const messageValue of messages) {
        const message = messageValue as Record<string, unknown>;
        findings.push({
          check,
          file_path: normalizeFindingPath(projectRoot, filePath),
          line: typeof message.line === 'number' ? message.line : undefined,
          column: typeof message.column === 'number' ? message.column : undefined,
          severity: String(message.type || message.severity || '').toLowerCase().includes('warning')
            ? 'warning'
            : 'error',
          message: String(message.message || 'Quality finding'),
        });
      }
    }
    return findings;
  }
  return [];
}

export function parseFindings(check: string, projectRoot: string, stdout: string, stderr: string): Finding[] {
  const combined = [stdout, stderr].filter(Boolean).join('\n');
  for (const candidate of [stdout, stderr, combined]) {
    try {
      const parsed = findingsFromJson(check, projectRoot, JSON.parse(candidate));
      if (parsed.length) return parsed;
    } catch {
      // Fall through to line-oriented parsing.
    }
  }

  const findings: Finding[] = [];
  const linePattern = /^(.+?):(\d+)(?::(\d+))?\s*[:\-]\s*(.+)$/gm;
  let match: RegExpExecArray | null;
  while ((match = linePattern.exec(combined)) !== null) {
    findings.push({
      check,
      file_path: normalizeFindingPath(projectRoot, match[1]),
      line: Number(match[2]),
      column: match[3] ? Number(match[3]) : undefined,
      severity: /\bwarn(?:ing)?\b/i.test(match[4]) ? 'warning' : 'error',
      message: match[4].trim(),
    });
  }
  return findings;
}

function overlaps(line: number | undefined, ranges: ChangedLineRange[]): boolean {
  return line !== undefined && ranges.some((range) => line >= range.start && line <= range.end);
}

export async function runQualityChecks(args: {
  projectRoot: string;
  config: TestingConfig;
  requestedExecutor: Executor;
  checks: QualityCheck[];
  paths: string[];
  changedLines: Array<{ path: string; ranges: ChangedLineRange[] }>;
  allowNetwork: boolean;
  validationRunId?: string;
  timeoutMs?: number;
}): Promise<{
  test_runs: Array<{
    test_run_id: string;
    check: QualityCheck;
    execution_outcome: string;
    quality_status: 'CLEAN' | 'FINDINGS' | 'BLOCKED' | 'ERROR';
    exit_code: number | null;
  }>;
  new_or_changed_findings: Finding[];
  affected_existing_findings: Finding[];
  unscoped_findings: Finding[];
  warnings: string[];
}> {
  const executor = await resolveExecutor(args.projectRoot, args.requestedExecutor, args.config);
  const changedMap = new Map(
    args.changedLines.map((item) => [normalizeRelativePath(args.projectRoot, item.path), item.ranges]),
  );
  const allFindings: Finding[] = [];
  const testRuns = [];
  const warnings: string[] = [];

  for (const check of [...new Set(args.checks)]) {
    let command: CommandSpec | undefined;
    let blockedReason: string | undefined;
    try {
      command = await buildQualityCommand({
        projectRoot: args.projectRoot,
        executor,
        check,
        paths: args.paths,
        allowNetwork: args.allowNetwork && args.config.allow_network_checks,
      });
    } catch (error) {
      blockedReason = error instanceof Error ? error.message : String(error);
    }

    const manifest = await executeRecordedRun({
      projectRoot: args.projectRoot,
      config: args.config,
      kind: 'quality',
      runner: check,
      executor,
      command,
      qualityCheck: check,
      validationRunId: args.validationRunId,
      timeoutMs: args.timeoutMs,
      environment: {
        allow_network: args.allowNetwork && args.config.allow_network_checks,
        requested_paths: args.paths,
      },
      blockedReason,
    });
    const collected = await new ArtifactStore(args.projectRoot, args.config)
      .collect(manifest.test_run_id, true, args.config.max_output_bytes);
    const stdout = collected.artifacts.find((item) => item.name === 'stdout.log')?.excerpt || '';
    const stderr = collected.artifacts.find((item) => item.name === 'stderr.log')?.excerpt || '';
    const findings = parseFindings(check, args.projectRoot, stdout, stderr);
    allFindings.push(...findings);
    const qualityStatus: 'CLEAN' | 'FINDINGS' | 'BLOCKED' | 'ERROR' = blockedReason
      ? 'BLOCKED'
      : findings.length > 0
        ? 'FINDINGS'
        : manifest.execution_outcome === 'PASSED'
          ? 'CLEAN'
          : 'ERROR';
    testRuns.push({
      test_run_id: manifest.test_run_id,
      check,
      execution_outcome: manifest.execution_outcome,
      quality_status: qualityStatus,
      exit_code: manifest.exit_code,
    });
    if (blockedReason) warnings.push(check + ': ' + blockedReason);
  }

  const newOrChanged: Finding[] = [];
  const affectedExisting: Finding[] = [];
  const unscoped: Finding[] = [];

  for (const finding of allFindings) {
    if (!finding.file_path || !changedMap.has(finding.file_path)) {
      unscoped.push(finding);
      continue;
    }
    const ranges = changedMap.get(finding.file_path)!;
    if (overlaps(finding.line, ranges)) newOrChanged.push(finding);
    else affectedExisting.push(finding);
  }

  if (!args.changedLines.length && allFindings.length) {
    warnings.push('No changed-line metadata was supplied; findings cannot be classified as new or changed.');
  }

  return {
    test_runs: testRuns,
    new_or_changed_findings: newOrChanged,
    affected_existing_findings: affectedExisting,
    unscoped_findings: unscoped,
    warnings,
  };
}
