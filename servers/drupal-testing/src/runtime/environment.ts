import { access, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';
import type { TestingConfig } from '../config.js';
import type {
  CapabilityState,
  Executor,
  ResolvedExecutor,
  TestLevel,
} from '../contracts/types.js';
import { databaseFingerprint } from './safety.js';

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function commandAvailable(command: string, args: string[], cwd: string): Promise<boolean> {
  return await new Promise<boolean>((resolveResult) => {
    let settled = false;
    const child = spawn(command, args, {
      cwd,
      env: process.env,
      shell: false,
      stdio: 'ignore',
    });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      if (!settled) {
        settled = true;
        resolveResult(false);
      }
    }, 5_000);
    timer.unref();
    child.on('error', () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolveResult(false);
      }
    });
    child.on('close', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolveResult(code === 0);
      }
    });
  });
}

async function firstExisting(paths: string[]): Promise<string | undefined> {
  for (const path of paths) {
    if (await exists(path)) return path;
  }
  return undefined;
}

export async function resolveExecutor(
  projectRoot: string,
  requested: Executor,
  config: TestingConfig,
): Promise<ResolvedExecutor> {
  let executor: ResolvedExecutor;
  const choice = requested === 'auto' ? config.default_executor : requested;

  if (choice !== 'auto') {
    executor = choice;
  } else if (await exists(resolve(projectRoot, '.lando.yml'))) {
    executor = 'lando';
  } else if (await exists(resolve(projectRoot, '.ddev'))) {
    executor = 'ddev';
  } else {
    executor = 'local';
  }

  if (!config.allowed_executors.includes(executor)) {
    throw new Error('Executor is not allowlisted by .drupal-testing.json: ' + executor);
  }
  return executor;
}

async function readPhpunitEnvironment(projectRoot: string): Promise<Record<string, string>> {
  const file = await firstExisting([
    resolve(projectRoot, 'phpunit.xml'),
    resolve(projectRoot, 'phpunit.xml.dist'),
    resolve(projectRoot, 'web/core/phpunit.xml'),
    resolve(projectRoot, 'web/core/phpunit.xml.dist'),
    resolve(projectRoot, 'docroot/core/phpunit.xml'),
    resolve(projectRoot, 'docroot/core/phpunit.xml.dist'),
  ]);
  if (!file) return {};

  const xml = await readFile(file, 'utf8');
  const values: Record<string, string> = {};
  const envPattern = /<env\s+name=["']([^"']+)["']\s+value=["']([^"']*)["'][^>]*>/g;
  let match: RegExpExecArray | null;
  while ((match = envPattern.exec(xml)) !== null) {
    values[match[1]] = match[2];
  }
  return values;
}

export interface EnvironmentInspection {
  executor: ResolvedExecutor;
  capabilities: CapabilityState[];
  quality_analyzers: Array<{
    check: string;
    configured: boolean;
    executable?: string;
    missing?: string;
  }>;
  test_db?: {
    configured: true;
    allowed: boolean;
    fingerprint: string;
    descriptor: string;
  };
  base_url_configured: boolean;
  webdriver_configured: boolean;
  package_manager?: 'pnpm' | 'npm' | 'yarn';
  warnings: string[];
}

export async function inspectEnvironment(
  projectRoot: string,
  requestedExecutor: Executor,
  config: TestingConfig,
): Promise<EnvironmentInspection> {
  const executor = await resolveExecutor(projectRoot, requestedExecutor, config);
  const phpunit = await firstExisting([
    resolve(projectRoot, 'vendor/bin/phpunit'),
    resolve(projectRoot, 'web/core/vendor/bin/phpunit'),
    resolve(projectRoot, 'docroot/core/vendor/bin/phpunit'),
  ]);
  const autoloader = await firstExisting([
    resolve(projectRoot, 'vendor/autoload.php'),
    resolve(projectRoot, 'autoload.php'),
  ]);
  const phpunitEnv = await readPhpunitEnvironment(projectRoot);
  const simpletestDb = process.env.SIMPLETEST_DB || phpunitEnv.SIMPLETEST_DB;
  const baseUrl = process.env.SIMPLETEST_BASE_URL || phpunitEnv.SIMPLETEST_BASE_URL;
  const webdriver = process.env.MINK_DRIVER_ARGS_WEBDRIVER
    || process.env.DRUPAL_TEST_WEBDRIVER_HOSTNAME
    || phpunitEnv.MINK_DRIVER_ARGS_WEBDRIVER
    || phpunitEnv.DRUPAL_TEST_WEBDRIVER_HOSTNAME;

  const db = simpletestDb ? databaseFingerprint(simpletestDb) : undefined;
  const dbAllowed = db ? config.allowed_test_db_fingerprints.includes(db.fingerprint) : false;

  const packageManager = await exists(resolve(projectRoot, 'pnpm-lock.yaml'))
    ? 'pnpm'
    : await exists(resolve(projectRoot, 'yarn.lock'))
      ? 'yarn'
      : await exists(resolve(projectRoot, 'package.json'))
        ? 'npm'
        : undefined;

  const jsRunner = await firstExisting([
    resolve(projectRoot, 'node_modules/.bin/vitest'),
    resolve(projectRoot, 'node_modules/.bin/jest'),
  ]);
  const phpRuntimeAvailable = executor === 'local'
    ? await commandAvailable('php', ['--version'], projectRoot)
    : executor === 'lando'
      ? await commandAvailable('lando', ['php', '--version'], projectRoot)
      : await commandAvailable('ddev', ['exec', 'php', '--version'], projectRoot);
  const javascriptExecutorSupported = executor === 'local';

  const prerequisites = {
    unit: [
      ['PHP runtime available through selected executor', phpRuntimeAvailable],
      ['PHPUnit executable', Boolean(phpunit)],
      ['Composer autoloader', Boolean(autoloader)],
    ],
    kernel: [
      ['PHP runtime available through selected executor', phpRuntimeAvailable],
      ['PHPUnit executable', Boolean(phpunit)],
      ['Composer autoloader', Boolean(autoloader)],
      ['SIMPLETEST_DB configured', Boolean(simpletestDb)],
      ['SIMPLETEST_DB fingerprint allowlisted', dbAllowed],
    ],
    functional: [
      ['PHP runtime available through selected executor', phpRuntimeAvailable],
      ['PHPUnit executable', Boolean(phpunit)],
      ['Composer autoloader', Boolean(autoloader)],
      ['SIMPLETEST_DB configured', Boolean(simpletestDb)],
      ['SIMPLETEST_DB fingerprint allowlisted', dbAllowed],
      ['SIMPLETEST_BASE_URL configured', Boolean(baseUrl)],
    ],
    functional_javascript: [
      ['PHP runtime available through selected executor', phpRuntimeAvailable],
      ['PHPUnit executable', Boolean(phpunit)],
      ['Composer autoloader', Boolean(autoloader)],
      ['SIMPLETEST_DB configured', Boolean(simpletestDb)],
      ['SIMPLETEST_DB fingerprint allowlisted', dbAllowed],
      ['SIMPLETEST_BASE_URL configured', Boolean(baseUrl)],
      ['WebDriver configured', Boolean(webdriver)],
    ],
    javascript: [
      ['Local executor selected for JavaScript v0.1', javascriptExecutorSupported],
      ['package.json present', await exists(resolve(projectRoot, 'package.json'))],
      ['JavaScript package manager detected', Boolean(packageManager)],
      ['Vitest or Jest executable', Boolean(jsRunner)],
    ],
  } satisfies Record<TestLevel, Array<[string, boolean]>>;

  const capabilities = (Object.entries(prerequisites) as Array<[TestLevel, Array<[string, boolean]>]>)
    .map(([capability, checks]): CapabilityState => {
      const missing = checks.filter(([, ok]) => !ok).map(([name]) => name);
      return {
        capability,
        available: missing.length === 0,
        status: missing.length === 0 ? 'AVAILABLE' : 'BLOCKED',
        prerequisites: checks.map(([name]) => name),
        missing,
        executor,
      };
    });

  const qualityCandidates: Array<[string, string[]]> = [
    ['phpcs', ['vendor/bin/phpcs']],
    ['phpstan', ['vendor/bin/phpstan']],
    ['drupal_check', ['vendor/bin/drupal-check']],
    ['rector', ['vendor/bin/rector']],
    ['twig_cs', ['vendor/bin/twig-cs-fixer']],
    ['eslint', ['node_modules/.bin/eslint']],
    ['stylelint', ['node_modules/.bin/stylelint']],
  ];
  const qualityAnalyzers = await Promise.all(
    qualityCandidates.map(async ([check, candidates]) => {
      const executable = await firstExisting(candidates.map((candidate) => resolve(projectRoot, candidate)));
      return executable
        ? { check, configured: true, executable: executable.slice(projectRoot.length + 1) }
        : { check, configured: false, missing: candidates.join(' or ') };
    }),
  );
  qualityAnalyzers.push(
    { check: 'composer_validate', configured: await exists(resolve(projectRoot, 'composer.json')), executable: 'composer' },
    { check: 'composer_audit', configured: await exists(resolve(projectRoot, 'composer.lock')), executable: 'composer' },
  );

  return {
    executor,
    capabilities,
    quality_analyzers: qualityAnalyzers,
    ...(db ? {
      test_db: {
        configured: true as const,
        allowed: dbAllowed,
        fingerprint: db.fingerprint,
        descriptor: db.descriptor,
      },
    } : {}),
    base_url_configured: Boolean(baseUrl),
    webdriver_configured: Boolean(webdriver),
    package_manager: packageManager,
    warnings: db && !dbAllowed
      ? ['Database-backed tests are blocked until this test DB fingerprint is allowlisted.']
      : [],
  };
}
