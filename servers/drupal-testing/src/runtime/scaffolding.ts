import { access, mkdir, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname } from 'node:path';
import type { TestLevel } from '../contracts/types.js';
import { resolveSafeWritePath, safeIdentifier } from './safety.js';

export interface RequirementInput {
  id: string;
  revision: number;
  source: string;
  expected_behavior: string;
  actor?: string;
}

function phpEscape(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function phpValue(value: unknown, indent = 0): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string') return "'" + phpEscape(value) + "'";
  if (Array.isArray(value)) {
    return '[' + value.map((item) => phpValue(item, indent + 2)).join(', ') + ']';
  }
  if (typeof value === 'object') {
    const padding = ' '.repeat(indent + 2);
    const closing = ' '.repeat(indent);
    const entries = Object.entries(value as Record<string, unknown>)
      .map(([key, item]) => padding + "'" + phpEscape(key) + "' => " + phpValue(item, indent + 2));
    return entries.length ? '[\n' + entries.join(',\n') + ',\n' + closing + ']' : '[]';
  }
  return 'NULL';
}

function phpBaseClass(level: Exclude<TestLevel, 'javascript'>): {
  importLine: string;
  baseClass: string;
  directory: string;
} {
  switch (level) {
    case 'kernel':
      return {
        importLine: 'use Drupal\\KernelTests\\KernelTestBase;',
        baseClass: 'KernelTestBase',
        directory: 'Kernel',
      };
    case 'functional':
      return {
        importLine: 'use Drupal\\Tests\\BrowserTestBase;',
        baseClass: 'BrowserTestBase',
        directory: 'Functional',
      };
    case 'functional_javascript':
      return {
        importLine: 'use Drupal\\FunctionalJavascriptTests\\WebDriverTestBase;',
        baseClass: 'WebDriverTestBase',
        directory: 'FunctionalJavascript',
      };
    case 'unit':
    default:
      return {
        importLine: 'use Drupal\\Tests\\UnitTestCase;',
        baseClass: 'UnitTestCase',
        directory: 'Unit',
      };
  }
}

export function scaffoldTestSkeleton(args: {
  requirement: RequirementInput;
  level: TestLevel;
  module_name: string;
  class_name: string;
  modules: string[];
  dependencies: string[];
  mocks: string[];
}): {
  proposed_content: string;
  suggested_relative_path: string;
  resolved_dependencies: string[];
  unresolved_dependencies: string[];
  confidence: number;
  requires_human_review: boolean;
} {
  const moduleName = safeIdentifier(args.module_name, 'module_name');
  const className = safeIdentifier(args.class_name, 'class_name');
  const description = args.requirement.expected_behavior.replace(/\s+/g, ' ').trim();

  if (args.level === 'javascript') {
    const lines = [
      "import { describe, expect, it } from 'vitest';",
      '',
      "describe('" + args.requirement.id.replace(/'/g, "\\'") + "', () => {",
      "  it('" + description.replace(/'/g, "\\'") + "', () => {",
      "    // Arrange and act using the requirement's explicit actor and fixtures.",
      '    const actual = undefined;',
      '',
      '    // Replace this placeholder with the requirement-level assertion.',
      '    expect(actual).toBeDefined();',
      '  });',
      '});',
      '',
    ];
    return {
      proposed_content: lines.join('\n'),
      suggested_relative_path: 'web/modules/custom/' + moduleName + '/js/tests/' + className + '.test.ts',
      resolved_dependencies: args.dependencies,
      unresolved_dependencies: args.mocks,
      confidence: args.mocks.length ? 0.55 : 0.7,
      requires_human_review: true,
    };
  }

  const base = phpBaseClass(args.level);
  const namespace = 'Drupal\\Tests\\' + moduleName + '\\' + base.directory;
  const moduleLine = args.level === 'unit'
    ? []
    : [
      '',
      '  /**',
      '   * {@inheritdoc}',
      '   */',
      "  protected static $modules = " + phpValue([...new Set(args.modules)]) + ';',
    ];

  const lines = [
    '<?php',
    '',
    'declare(strict_types=1);',
    '',
    'namespace ' + namespace + ';',
    '',
    base.importLine,
    '',
    '/**',
    ' * Covers requirement ' + args.requirement.id + ' revision ' + args.requirement.revision + '.',
    ' *',
    ' * Source: ' + args.requirement.source.replace(/\*\//g, '* /'),
    ' * Expected: ' + description.replace(/\*\//g, '* /'),
    ' *',
    ' * @group ' + moduleName,
    ' */',
    'final class ' + className + ' extends ' + base.baseClass + ' {',
    ...moduleLine,
    '',
    '  /**',
    '   * Verifies the ledger-backed requirement behavior.',
    '   */',
    '  public function testRequirementBehavior(): void {',
    '    // Arrange the actor and fixtures described by the requirement.',
    '',
    '    // Act on the mapped implementation behavior.',
    '',
    "    $this->fail('Replace this placeholder with the requirement-level assertion.');",
    '  }',
    '',
    '}',
    '',
  ];

  return {
    proposed_content: lines.join('\n'),
    suggested_relative_path:
      'web/modules/custom/' + moduleName + '/tests/src/' + base.directory + '/' + className + '.php',
    resolved_dependencies: [...new Set([...args.dependencies, ...args.modules])],
    unresolved_dependencies: args.mocks,
    confidence: args.mocks.length ? 0.6 : 0.8,
    requires_human_review: true,
  };
}

export async function writeScaffold(
  projectRoot: string,
  relativePath: string,
  content: string,
  overwrite: boolean,
): Promise<string> {
  const outputPath = await resolveSafeWritePath(projectRoot, relativePath);
  if (!overwrite) {
    try {
      await access(outputPath, constants.F_OK);
      throw new Error('Refusing to overwrite existing scaffold: ' + relativePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, content, { encoding: 'utf8', flag: overwrite ? 'w' : 'wx' });
  return outputPath;
}

export function scaffoldFixtureCode(args: {
  entity_type: string;
  bundle?: string;
  fields: Record<string, unknown>;
  account?: {
    roles?: string[];
    permissions?: string[];
    values?: Record<string, unknown>;
  };
  content_model_evidence: Array<Record<string, unknown>>;
  unresolved_dependencies: string[];
}): {
  fixture_code: string;
  resolved_dependencies: string[];
  unresolved_dependencies: string[];
  confidence: number;
  requires_human_review: boolean;
} {
  safeIdentifier(args.entity_type, 'entity_type');
  if (args.bundle) safeIdentifier(args.bundle, 'bundle');

  const values: Record<string, unknown> = { ...args.fields };
  if (args.bundle && values.type === undefined && values.bundle === undefined) {
    values.type = args.bundle;
  }

  const lines = [
    "$storage = \\Drupal::entityTypeManager()->getStorage('" + phpEscape(args.entity_type) + "');",
    '$entity = $storage->create(' + phpValue(values) + ');',
    '$entity->save();',
  ];

  if (args.account) {
    const accountValues = {
      status: 1,
      ...(args.account.values || {}),
      roles: args.account.roles || [],
    };
    lines.push(
      '',
      "$account = \\Drupal::entityTypeManager()->getStorage('user')->create(" + phpValue(accountValues) + ');',
      '$account->save();',
    );
    if (args.account.permissions?.length) {
      lines.push('// Requested permissions must be provided through reviewed role configuration: '
        + args.account.permissions.join(', '));
    }
  }

  const evidenceResolved = args.content_model_evidence
    .map((item) => typeof item.id === 'string' ? item.id : undefined)
    .filter((item): item is string => Boolean(item));

  return {
    fixture_code: lines.join('\n') + '\n',
    resolved_dependencies: evidenceResolved,
    unresolved_dependencies: args.unresolved_dependencies,
    confidence: args.unresolved_dependencies.length ? 0.55 : (evidenceResolved.length ? 0.85 : 0.65),
    requires_human_review: args.unresolved_dependencies.length > 0 || evidenceResolved.length === 0,
  };
}
