import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { Page } from 'playwright';
import type { ActorFailureCode, PreprovisionedAccount } from './actorPolicy.js';

const execFileAsync = promisify(execFile);

export class ActorAuthError extends Error {
  constructor(public readonly code: ActorFailureCode, message: string) {
    super(message);
    this.name = 'ActorAuthError';
  }
}

function detectExecutor(projectRoot: string): 'lando' | 'ddev' | 'local' {
  if (existsSync(join(projectRoot, '.lando.yml'))) return 'lando';
  if (existsSync(join(projectRoot, '.ddev'))) return 'ddev';
  return 'local';
}

/**
 * Ephemeral-account driver: mints a one-time login link via Drush and navigates the
 * session to it, establishing an authenticated cookie. The one-time login URL is a
 * secret and is NEVER returned, logged, or attached to the session — only the fact that
 * authentication succeeded is recorded by the caller.
 */
export async function authenticateWithDrushUli(
  page: Page,
  options: { projectRoot: string; actorId: string; targetUrl: string },
): Promise<void> {
  const { projectRoot, actorId, targetUrl } = options;
  const executor = detectExecutor(projectRoot);

  // uid when numeric, otherwise treat as an account name.
  const isUid = /^\d+$/.test(actorId);
  const uliArgs = ['uli', '--no-browser', isUid ? `--uid=${actorId}` : `--name=${actorId}`];

  let stdout = '';
  try {
    if (executor === 'lando') {
      ({ stdout } = await execFileAsync('lando', ['drush', ...uliArgs], { cwd: projectRoot }));
    } else if (executor === 'ddev') {
      ({ stdout } = await execFileAsync('ddev', ['drush', ...uliArgs], { cwd: projectRoot }));
    } else {
      const vendorDrush = resolve(projectRoot, 'vendor/bin/drush');
      const drushCmd = existsSync(vendorDrush) ? vendorDrush : 'drush';
      ({ stdout } = await execFileAsync(drushCmd, uliArgs, { cwd: projectRoot }));
    }
  } catch (error) {
    // Do not surface stdout/stderr (may contain the one-time link).
    throw new ActorAuthError(
      'DRIVER_UNAVAILABLE',
      `drush uli driver could not run for environment executor '${executor}'. Verify Drush is installed and the project root is correct.`,
    );
  }

  const loginPath = extractLoginPath(stdout);
  if (!loginPath) {
    throw new ActorAuthError('DRIVER_UNAVAILABLE', 'drush uli did not return a usable one-time login link.');
  }

  // Rebind the one-time link path to the target origin so it works through the same host
  // the caller is observing (drush prints a placeholder/default host).
  const origin = new URL(targetUrl).origin;
  const loginUrl = origin + loginPath;
  try {
    await page.goto(loginUrl, { waitUntil: 'networkidle' });
  } catch (error) {
    throw new ActorAuthError('DRIVER_UNAVAILABLE', 'Navigation to the one-time login link failed.');
  }
}

function extractLoginPath(drushOutput: string): string | null {
  const match = drushOutput.match(/https?:\/\/[^\s]+\/user\/reset\/[^\s]+/);
  if (!match) return null;
  try {
    const url = new URL(match[0]);
    return url.pathname + url.search;
  } catch {
    return null;
  }
}

/**
 * Pre-provisioned QA account driver: performs a standard Drupal login form submission
 * using credentials resolved from environment/secret references. Credentials are used
 * transiently and never returned, logged, or stored on the session.
 */
export async function authenticateWithPreprovisionedAccount(
  page: Page,
  options: {
    targetUrl: string;
    account: PreprovisionedAccount;
    username: string;
    password: string;
  },
): Promise<void> {
  const origin = new URL(options.targetUrl).origin;
  const loginUrl = origin + (options.account.login_path || '/user/login');

  try {
    await page.goto(loginUrl, { waitUntil: 'networkidle' });
  } catch {
    throw new ActorAuthError('DRIVER_UNAVAILABLE', 'Navigation to the login form failed.');
  }

  const nameField = page.locator('input[name="name"], #edit-name').first();
  const passField = page.locator('input[name="pass"], #edit-pass').first();
  const submit = page.locator('#edit-submit, button[type="submit"], input[type="submit"]').first();

  try {
    await nameField.fill(options.username, { timeout: 10_000 });
    await passField.fill(options.password, { timeout: 10_000 });
    await Promise.all([
      page.waitForLoadState('networkidle'),
      submit.click({ timeout: 10_000 }),
    ]);
  } catch {
    throw new ActorAuthError('DRIVER_UNAVAILABLE', 'Login form interaction failed (fields or submit not found).');
  }

  // Verify authentication succeeded without leaking credentials: a failed login re-renders
  // the login form with a name field still present and a status/error message.
  const stillOnLogin = await nameField.count().catch(() => 0);
  const errorVisible = await page
    .locator('.messages--error, [role="alert"]')
    .count()
    .catch(() => 0);
  if (stillOnLogin > 0 && errorVisible > 0) {
    throw new ActorAuthError('ACCOUNT_NOT_CONFIGURED', 'Pre-provisioned account login was rejected by the site.');
  }
}
