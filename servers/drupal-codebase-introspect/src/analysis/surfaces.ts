import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { ChangedLineRange, RawChange } from '../repo/changeset.js';

/**
 * ChangesetItem mirrors the fixed contract consumed by
 * `drupal-testing:select_tests_for_changeset`
 * (servers/drupal-testing/src/contracts/types.ts). Do not add or rename fields.
 */
export interface ChangesetItem {
  path: string;
  status?: string;
  surfaces: string[];
  changed_symbols: string[];
  changed_lines: ChangedLineRange[];
}

export type SpecialistNecessity = 'required' | 'optional';

export interface SpecialistRoute {
  specialist: string;
  necessity: SpecialistNecessity;
  surfaces: string[];
  reason: string;
}

/** Deterministic path/extension → Drupal surface class mapping. */
export function classifySurfaces(path: string): string[] {
  const p = path.toLowerCase();
  const surfaces = new Set<string>();

  if (p.endsWith('.routing.yml')) surfaces.add('routing');
  if (p.endsWith('.services.yml')) surfaces.add('services');
  if (p.endsWith('.permissions.yml')) surfaces.add('access');
  if (/\.links\.(menu|task|action|contextual)\.yml$/.test(p) || p.endsWith('.menu.yml')) surfaces.add('menu');
  if (p.endsWith('.libraries.yml')) surfaces.add('libraries');
  if (p.endsWith('.info.yml')) surfaces.add('extension_info');
  if (p.endsWith('.install')) {
    surfaces.add('update_hook');
    surfaces.add('schema');
  }
  if (p.endsWith('.theme')) {
    surfaces.add('preprocess');
    surfaces.add('render');
  }
  if (p.endsWith('.html.twig') || p.endsWith('.twig')) {
    surfaces.add('template');
    surfaces.add('render');
  }
  if (p.endsWith('.scss') || p.endsWith('.css')) {
    surfaces.add('style');
    surfaces.add('render');
  }
  if (p.endsWith('.js')) surfaces.add('javascript');
  if (p.endsWith('.component.yml') || /\/components\//.test(p)) {
    surfaces.add('sdc');
    surfaces.add('render');
  }
  if (/(^|\/)config\//.test(p) && p.endsWith('.yml')) surfaces.add('config');
  if (/(^|\/)migrations\//.test(p) || /migrate_plus\.migration\./.test(p)) surfaces.add('migration');
  if (p.endsWith('composer.json') || p.endsWith('composer.lock')) surfaces.add('dependency');
  if (/(^|\/)tests?\//.test(p)) surfaces.add('test');

  // PHP source classification by src/ subtree.
  if (/\.(php|module|inc)$/.test(p)) {
    if (/\/src\/controller\//.test(p)) {
      surfaces.add('controller');
      surfaces.add('render');
    } else if (/\/src\/form\//.test(p)) surfaces.add('form');
    else if (/\/src\/plugin\//.test(p)) surfaces.add('plugin');
    else if (/\/src\/eventsubscriber\//.test(p)) surfaces.add('event_subscriber');
    else if (/\/src\/(access|accesscheck)\//.test(p)) surfaces.add('access');
    else if (/\/src\/entity\//.test(p)) surfaces.add('entity');
    else surfaces.add('php_logic');
  }

  if (surfaces.size === 0) surfaces.add('other');
  return [...surfaces].sort();
}

/**
 * Attribute changed lines to the nearest enclosing top-level declaration (PHP symbols or
 * top-level YAML keys). Deterministic, regex-based, and bounded — never claims completeness
 * beyond the declaration lines it can see.
 */
export async function extractChangedSymbols(
  rootDir: string,
  path: string,
  changedLines: ChangedLineRange[],
): Promise<string[]> {
  if (changedLines.length === 0) return [];
  let content: string;
  try {
    content = await readFile(resolve(rootDir, path), 'utf8');
  } catch {
    return [];
  }
  const lines = content.split('\n');
  const p = path.toLowerCase();

  const declarations: Array<{ line: number; name: string }> = [];
  const push = (line: number, name?: string) => {
    if (name) declarations.push({ line, name });
  };

  const isPhp = /\.(php|module|inc|install|theme|profile)$/.test(p);
  const isYaml = /\.ya?ml$/.test(p);
  const isTwig = /\.twig$/.test(p);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    if (isPhp) {
      const fn = line.match(/function\s+(\w+)\s*\(/);
      if (fn) push(lineNo, fn[1]);
      const cls = line.match(/\b(?:class|interface|trait|enum)\s+(\w+)/);
      if (cls) push(lineNo, cls[1]);
    } else if (isYaml) {
      const key = line.match(/^([A-Za-z0-9_.]+):/);
      if (key) push(lineNo, key[1]);
    } else if (isTwig) {
      const block = line.match(/\{%\s*block\s+(\w+)/);
      if (block) push(lineNo, `block:${block[1]}`);
    }
  }

  if (declarations.length === 0) return [];
  declarations.sort((a, b) => a.line - b.line);

  const symbols = new Set<string>();
  for (const range of changedLines) {
    for (let line = range.start; line <= range.end; line++) {
      let enclosing: string | undefined;
      for (const decl of declarations) {
        if (decl.line <= line) enclosing = decl.name;
        else break;
      }
      if (enclosing) symbols.add(enclosing);
    }
  }
  return [...symbols].sort();
}

/** Build ChangesetItem[] from raw git changes. */
export async function buildChangesetItems(rootDir: string, changes: RawChange[]): Promise<ChangesetItem[]> {
  const items: ChangesetItem[] = [];
  for (const change of changes) {
    const surfaces = classifySurfaces(change.path);
    const changed_symbols =
      change.status === 'D' ? [] : await extractChangedSymbols(rootDir, change.path, change.changed_lines);
    items.push({
      path: change.path,
      status: change.status,
      surfaces,
      changed_symbols,
      changed_lines: change.changed_lines,
    });
  }
  return items;
}

/** Map the aggregate surface set to required/optional specialist routes. */
export function deriveSpecialistRoutes(items: ChangesetItem[]): SpecialistRoute[] {
  const surfacePaths = new Map<string, Set<string>>();
  for (const item of items) {
    for (const surface of item.surfaces) {
      if (!surfacePaths.has(surface)) surfacePaths.set(surface, new Set());
      surfacePaths.get(surface)!.add(item.path);
    }
  }
  const has = (...surfaces: string[]) => surfaces.some((s) => surfacePaths.has(s));
  const pathsFor = (...surfaces: string[]) =>
    [...new Set(surfaces.flatMap((s) => [...(surfacePaths.get(s) ?? [])]))].sort();

  const routes: SpecialistRoute[] = [];

  if (has('config')) {
    routes.push({
      specialist: 'config-deploy-gate',
      necessity: 'required',
      surfaces: ['config'],
      reason: 'Configuration objects changed; config/deployment drift must be gated.',
    });
  }
  if (has('update_hook', 'schema')) {
    routes.push({
      specialist: 'update-hook-safety',
      necessity: 'required',
      surfaces: ['update_hook', 'schema'].filter((s) => surfacePaths.has(s)),
      reason: 'Install/update/schema code changed; update-hook safety must be reviewed.',
    });
  }
  if (has('template', 'render', 'style', 'libraries', 'sdc', 'preprocess')) {
    routes.push({
      specialist: 'render-path-debugger',
      necessity: 'required',
      surfaces: pathsFor('template', 'render', 'style', 'libraries', 'sdc', 'preprocess').length
        ? ['template', 'render', 'style', 'libraries', 'sdc', 'preprocess'].filter((s) => surfacePaths.has(s))
        : [],
      reason: 'Render/theme surfaces changed; render-path behavior must be audited.',
    });
  }
  if (has('access')) {
    routes.push({
      specialist: 'cacheability-access-auditor',
      necessity: 'required',
      surfaces: ['access'],
      reason: 'Access/permission surfaces changed; access decisions and cacheability must be audited.',
    });
  }
  if (has('entity')) {
    routes.push({
      specialist: 'entity-query-analyzer',
      necessity: 'optional',
      surfaces: ['entity'],
      reason: 'Entity code changed; EntityQuery correctness may be affected.',
    });
  }
  if (has('php_logic', 'entity', 'controller', 'plugin')) {
    routes.push({
      specialist: 'query-performance-investigator',
      necessity: 'optional',
      surfaces: ['php_logic', 'entity', 'controller', 'plugin'].filter((s) => surfacePaths.has(s)),
      reason: 'Runtime PHP logic changed; query/runtime performance may be affected.',
    });
  }
  if (has('services', 'plugin', 'event_subscriber', 'dependency', 'routing')) {
    routes.push({
      specialist: 'reference-blast-radius',
      necessity: 'optional',
      surfaces: ['services', 'plugin', 'event_subscriber', 'dependency', 'routing'].filter((s) =>
        surfacePaths.has(s),
      ),
      reason: 'Service/plugin/route/dependency wiring changed; reference blast radius should be traced.',
    });
  }

  return routes;
}
