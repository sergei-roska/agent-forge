import { describe, expect, it } from 'vitest';
import type { ProcessResult } from '../src/contracts/types.js';
import { testingTools } from '../src/tools/testingTools.js';
import { parseFindings } from '../src/runtime/quality.js';
import { classifyOutcome } from '../src/runtime/runner.js';

function result(overrides: Partial<ProcessResult>): ProcessResult {
  return {
    exit_code: 1,
    signal: null,
    timed_out: false,
    stdout: '',
    stderr: '',
    stdout_truncated: false,
    stderr_truncated: false,
    duration_ms: 10,
    ...overrides,
  };
}

describe('runner outcomes, findings, and MCP catalog', () => {
  it('classifies technical outcomes without assigning a TDD verdict', () => {
    expect(classifyOutcome(result({ exit_code: 0 }))).toBe('PASSED');
    expect(classifyOutcome(result({ timed_out: true }))).toBe('TIMEOUT');
    expect(classifyOutcome(result({ stderr: 'PHP Parse error: unexpected token' }))).toBe('COMPILE_ERROR');
    expect(classifyOutcome(result({ stderr: 'SIMPLETEST_DB is not configured' }))).toBe('BOOTSTRAP_ERROR');
    expect(classifyOutcome(result({ stdout: 'FAILURES! Failed asserting that false is true.' })))
      .toBe('ASSERTION_FAILED');
  });

  it('parses line-oriented quality findings', () => {
    const findings = parseFindings(
      'phpcs',
      '/workspace/project',
      '/workspace/project/web/modules/custom/example/example.module:12:4 - Missing doc comment',
      '',
    );

    expect(findings).toEqual([
      {
        check: 'phpcs',
        file_path: 'web/modules/custom/example/example.module',
        line: 12,
        column: 4,
        severity: 'error',
        message: 'Missing doc comment',
      },
    ]);
  });

  it('exposes the eight roadmap tools', () => {
    expect(testingTools.map((tool) => tool.name)).toEqual([
      'inspect_test_environment',
      'discover_tests',
      'select_tests_for_changeset',
      'scaffold_test_skeleton',
      'scaffold_test_fixtures',
      'run_test',
      'run_quality_checks',
      'collect_test_artifacts',
    ]);
  });
});
