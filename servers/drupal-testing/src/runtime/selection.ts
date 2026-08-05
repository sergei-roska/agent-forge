import type {
  ChangesetItem,
  DiscoveredTest,
  ReferenceEdge,
} from '../contracts/types.js';

function inferModule(path: string): string | undefined {
  return path.match(/(?:modules|themes|profiles)\/(?:custom|contrib)\/([^/]+)/)?.[1];
}

function normalizedTokens(value: string): string[] {
  return value
    .replace(/\\/g, '/')
    .split(/[^A-Za-z0-9_]+/)
    .map((token) => token.toLowerCase())
    .filter((token) => token.length >= 3);
}

export function selectTests(
  tests: DiscoveredTest[],
  changeset: ChangesetItem[],
  referenceEdges: ReferenceEdge[],
): {
  focused_tests: Array<{
    test_id: string;
    file_path: string;
    level: string;
    rationale: string[];
    confidence: number;
    estimated_cost: 'low' | 'medium' | 'high' | 'very_high';
  }>;
  fallback_suites: Array<{
    module: string;
    test_ids: string[];
    rationale: string;
  }>;
  affected_surfaces_without_tests: Array<{
    path: string;
    surfaces: string[];
    reason: string;
  }>;
  unsupported_dynamic_references: ReferenceEdge[];
} {
  const selected = new Map<string, {
    test: DiscoveredTest;
    reasons: Set<string>;
    confidence: number;
  }>();
  const changedModules = new Set<string>();
  const unsupportedDynamic = referenceEdges.filter(
    (edge) => edge.edge_type === 'dynamic' || (edge.confidence !== undefined && edge.confidence < 0.5),
  );

  for (const change of changeset) {
    const module = inferModule(change.path);
    if (module) changedModules.add(module);

    const evidenceTokens = new Set([
      ...normalizedTokens(change.path),
      ...change.changed_symbols.flatMap(normalizedTokens),
      ...referenceEdges
        .filter((edge) => edge.source === change.path || edge.target === change.path)
        .flatMap((edge) => [...normalizedTokens(edge.source), ...normalizedTokens(edge.target)]),
    ]);

    for (const test of tests) {
      const reasons = new Set<string>();
      let confidence = 0;

      if (module && test.module === module) {
        reasons.add('same Drupal extension: ' + module);
        confidence = Math.max(confidence, 0.75);
      }

      const testTokens = new Set([
        ...normalizedTokens(test.file_path),
        ...normalizedTokens(test.class_name || ''),
        ...test.methods.flatMap(normalizedTokens),
      ]);
      const shared = [...evidenceTokens].filter((token) => testTokens.has(token));
      if (shared.length) {
        reasons.add('matching changed symbol/path tokens: ' + shared.slice(0, 5).join(', '));
        confidence = Math.max(confidence, 0.9);
      }

      const directEdge = referenceEdges.some((edge) => {
        const edgeTokens = new Set([...normalizedTokens(edge.source), ...normalizedTokens(edge.target)]);
        return [...testTokens].some((token) => edgeTokens.has(token));
      });
      if (directEdge) {
        reasons.add('supported reference edge intersects the test');
        confidence = Math.max(confidence, 0.85);
      }

      if (reasons.size > 0) {
        const existing = selected.get(test.test_id);
        if (existing) {
          reasons.forEach((reason) => existing.reasons.add(reason));
          existing.confidence = Math.max(existing.confidence, confidence);
        } else {
          selected.set(test.test_id, { test, reasons, confidence });
        }
      }
    }
  }

  const costByLevel: Record<DiscoveredTest['level'], 'low' | 'medium' | 'high' | 'very_high'> = {
    unit: 'low',
    javascript: 'low',
    kernel: 'medium',
    functional: 'high',
    functional_javascript: 'very_high',
  };

  const focusedTests = [...selected.values()]
    .map(({ test, reasons, confidence }) => ({
      test_id: test.test_id,
      file_path: test.file_path,
      level: test.level,
      rationale: [...reasons].sort(),
      confidence,
      estimated_cost: costByLevel[test.level],
    }))
    .sort((a, b) => b.confidence - a.confidence || a.file_path.localeCompare(b.file_path));

  const fallbackSuites = [...changedModules]
    .sort()
    .map((module) => ({
      module,
      test_ids: tests.filter((test) => test.module === module).map((test) => test.test_id).sort(),
      rationale: 'Module-level fallback for changed Drupal extension.',
    }))
    .filter((suite) => suite.test_ids.length > 0);

  const coveredModules = new Set(
    focusedTests
      .map((selectedTest) => tests.find((test) => test.test_id === selectedTest.test_id)?.module)
      .filter((module): module is string => Boolean(module)),
  );

  const affectedWithoutTests = changeset
    .filter((change) => {
      const module = inferModule(change.path);
      if (module) return !coveredModules.has(module) && !fallbackSuites.some((suite) => suite.module === module);
      return !focusedTests.some((test) => test.rationale.some((reason) => reason.includes('matching changed')));
    })
    .map((change) => ({
      path: change.path,
      surfaces: change.surfaces,
      reason: 'No discovered test could be linked by module, symbol/path token, or supported reference edge.',
    }));

  return {
    focused_tests: focusedTests,
    fallback_suites: fallbackSuites,
    affected_surfaces_without_tests: affectedWithoutTests,
    unsupported_dynamic_references: unsupportedDynamic,
  };
}
