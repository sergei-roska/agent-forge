import { describe, expect, it } from 'vitest';
import type { DiscoveredTest } from '../src/contracts/types.js';
import {
  scaffoldFixtureCode,
  scaffoldTestSkeleton,
} from '../src/runtime/scaffolding.js';
import { selectTests } from '../src/runtime/selection.js';

const testInventory: DiscoveredTest[] = [
  {
    test_id: 'example-unit',
    runner: 'phpunit',
    level: 'unit',
    file_path: 'web/modules/custom/example/tests/src/Unit/WidgetTest.php',
    class_name: 'WidgetTest',
    methods: ['testWidget'],
    groups: ['example'],
    module: 'example',
    source_associations: [
      { type: 'module', value: 'example', evidence: 'fixture' },
    ],
  },
];

describe('deterministic selection and scaffolding', () => {
  it('selects a same-module test and reports uncovered changes', () => {
    const result = selectTests(
      testInventory,
      [
        {
          path: 'web/modules/custom/example/src/Widget.php',
          surfaces: ['php'],
          changed_symbols: ['Widget'],
          changed_lines: [],
        },
        {
          path: 'web/themes/custom/site/templates/page.html.twig',
          surfaces: ['twig'],
          changed_symbols: [],
          changed_lines: [],
        },
      ],
      [],
    );

    expect(result.focused_tests[0].test_id).toBe('example-unit');
    expect(result.focused_tests[0].confidence).toBeGreaterThanOrEqual(0.75);
    expect(result.affected_surfaces_without_tests).toHaveLength(1);
  });

  it('generates a ledger-backed PHPUnit skeleton without pretending it is complete', () => {
    const proposal = scaffoldTestSkeleton({
      requirement: {
        id: 'PSP-123-AC-01',
        revision: 2,
        source: 'ticket body',
        expected_behavior: 'Editors can save a widget.',
      },
      level: 'kernel',
      module_name: 'example',
      class_name: 'WidgetSaveTest',
      modules: ['system', 'example'],
      dependencies: ['Widget'],
      mocks: ['dynamic service'],
    });

    expect(proposal.proposed_content).toContain('PSP-123-AC-01 revision 2');
    expect(proposal.proposed_content).toContain('KernelTestBase');
    expect(proposal.proposed_content).toContain('protected static $modules');
    expect(proposal.requires_human_review).toBe(true);
  });

  it('generates fixture code only from caller-supplied evidence', () => {
    const proposal = scaffoldFixtureCode({
      entity_type: 'node',
      bundle: 'article',
      fields: { title: 'Example' },
      content_model_evidence: [{ id: 'node.article' }],
      unresolved_dependencies: [],
    });

    expect(proposal.fixture_code).toContain("getStorage('node')");
    expect(proposal.fixture_code).toContain("'type' => 'article'");
    expect(proposal.resolved_dependencies).toEqual(['node.article']);
  });
});
