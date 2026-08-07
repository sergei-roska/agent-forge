import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

export type ActorType = 'anonymous' | 'ephemeral_account' | 'preprovisioned_account';
export type EnvironmentClass = 'local' | 'shared_non_production' | 'production';

/**
 * Distinct failure taxonomy required by the Actor contract. These are surfaced to the
 * caller so traceability can tell apart "the environment forbids this actor" from "the
 * auth driver could not run" from "the referenced account has no configured secrets".
 */
export type ActorFailureCode =
  | 'ENVIRONMENT_NOT_ALLOWLISTED'
  | 'DRIVER_UNAVAILABLE'
  | 'ACCOUNT_NOT_CONFIGURED';

export interface PreprovisionedAccount {
  /** Logical role label recorded in session provenance (never a credential). */
  role?: string;
  /** Environment variable name that holds the username (never the raw value). */
  username_env: string;
  /** Environment variable name that holds the password (never the raw value). */
  password_env: string;
  /** Login form path; defaults to /user/login. */
  login_path?: string;
}

export interface EnvironmentPolicy {
  id: string;
  class: EnvironmentClass;
  /** URL prefixes/hosts that resolve to this environment. Supports leading-`*` wildcard hosts. */
  url_patterns: string[];
  allowed_actor_types: ActorType[];
  /** Auth drivers permitted on this environment (local/disposable only). */
  drivers?: Array<'drush_uli'>;
  /** Pre-provisioned QA accounts, keyed by reference name (shared non-production only). */
  accounts?: Record<string, PreprovisionedAccount>;
}

export interface ActorConfig {
  actor_authentication_enabled: boolean;
  project_root: string | null;
  environments: EnvironmentPolicy[];
}

const DEFAULT_CONFIG: ActorConfig = {
  actor_authentication_enabled: false,
  project_root: null,
  environments: [],
};

let cached: ActorConfig | null = null;

function configPath(): string {
  return process.env.WEB_OBSERVE_CAPTURE_CONFIG
    ? resolve(process.env.WEB_OBSERVE_CAPTURE_CONFIG)
    : resolve(process.cwd(), '.web-observe-capture.json');
}

export function loadActorConfig(force = false): ActorConfig {
  if (cached && !force) return cached;
  const path = configPath();
  if (!existsSync(path)) {
    cached = DEFAULT_CONFIG;
    return cached;
  }
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<ActorConfig>;
    cached = normalizeConfig(raw);
  } catch (error) {
    throw new Error(
      `Invalid .web-observe-capture.json: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return cached;
}

function normalizeConfig(raw: Partial<ActorConfig>): ActorConfig {
  const environments = Array.isArray(raw.environments)
    ? raw.environments
        .filter((env): env is EnvironmentPolicy => Boolean(env && typeof env.id === 'string'))
        .map((env) => ({
          id: env.id,
          class: (['local', 'shared_non_production', 'production'] as EnvironmentClass[]).includes(env.class)
            ? env.class
            : ('production' as EnvironmentClass),
          url_patterns: Array.isArray(env.url_patterns) ? env.url_patterns.filter((p) => typeof p === 'string') : [],
          allowed_actor_types: Array.isArray(env.allowed_actor_types)
            ? (env.allowed_actor_types.filter((t) =>
                ['anonymous', 'ephemeral_account', 'preprovisioned_account'].includes(t),
              ) as ActorType[])
            : (['anonymous'] as ActorType[]),
          drivers: Array.isArray(env.drivers) ? env.drivers.filter((d) => d === 'drush_uli') : [],
          accounts: env.accounts && typeof env.accounts === 'object' ? env.accounts : {},
        }))
    : [];

  return {
    actor_authentication_enabled: raw.actor_authentication_enabled === true,
    project_root: typeof raw.project_root === 'string' && raw.project_root.trim() ? raw.project_root : null,
    environments,
  };
}

function hostMatches(pattern: string, url: URL): boolean {
  // Full prefix match (scheme + host [+ path]).
  if (pattern.startsWith('http://') || pattern.startsWith('https://')) {
    return url.href.startsWith(pattern) || `${url.protocol}//${url.host}`.startsWith(pattern.replace(/\/+$/, ''));
  }
  // Wildcard host, e.g. *.lndo.site
  if (pattern.startsWith('*.')) {
    const suffix = pattern.slice(1); // ".lndo.site"
    return url.hostname.endsWith(suffix);
  }
  // Bare host match.
  return url.hostname === pattern;
}

export function resolveEnvironment(targetUrl: string, config = loadActorConfig()): EnvironmentPolicy | null {
  let url: URL;
  try {
    url = new URL(targetUrl);
  } catch {
    return null;
  }
  for (const env of config.environments) {
    if (env.url_patterns.some((pattern) => hostMatches(pattern, url))) {
      return env;
    }
  }
  return null;
}

export interface ActorEvaluation {
  ok: boolean;
  actor_type: ActorType;
  provenance: ActorType | 'unavailable';
  role: string | null;
  environment_id: string | null;
  environment_class: EnvironmentClass | null;
  failure_code?: ActorFailureCode;
  message?: string;
  /** Resolved (never returned to caller) driver/account plan for the auth step. */
  plan?:
    | { kind: 'anonymous' }
    | { kind: 'drush_uli'; actor_id: string }
    | { kind: 'preprovisioned'; account: PreprovisionedAccount; username: string; password: string };
}

/**
 * Evaluate whether the requested actor is permitted for the target URL under the loaded
 * policy, and resolve the concrete (secret-bearing) plan needed to satisfy it. The
 * returned plan is for internal use only and must never be echoed back to the caller.
 */
export function evaluateActorRequest(input: {
  url: string;
  actor_type: ActorType;
  actor_id?: string;
}): ActorEvaluation {
  const { url, actor_type } = input;
  const actorId = input.actor_id?.trim() || '';

  // Anonymous is always permitted and needs no environment allowlisting.
  if (actor_type === 'anonymous') {
    const env = resolveEnvironment(url);
    return {
      ok: true,
      actor_type,
      provenance: 'anonymous',
      role: null,
      environment_id: env?.id ?? null,
      environment_class: env?.class ?? null,
      plan: { kind: 'anonymous' },
    };
  }

  const config = loadActorConfig();
  if (!config.actor_authentication_enabled) {
    return fail(actor_type, null, null, 'ENVIRONMENT_NOT_ALLOWLISTED',
      'Actor authentication is disabled. Set actor_authentication_enabled:true in .web-observe-capture.json and allowlist the environment.');
  }

  const env = resolveEnvironment(url, config);
  if (!env) {
    return fail(actor_type, null, null, 'ENVIRONMENT_NOT_ALLOWLISTED',
      `No allowlisted environment matches ${url}. Authenticated sessions require an explicit environment entry.`);
  }

  // Production authenticated sessions are strictly prohibited.
  if (env.class === 'production') {
    return fail(actor_type, env.id, env.class, 'ENVIRONMENT_NOT_ALLOWLISTED',
      'Authenticated sessions are strictly prohibited on production-class environments.');
  }

  if (!env.allowed_actor_types.includes(actor_type)) {
    return fail(actor_type, env.id, env.class, 'ENVIRONMENT_NOT_ALLOWLISTED',
      `Actor type '${actor_type}' is not allowed on environment '${env.id}' (${env.class}).`);
  }

  if (actor_type === 'ephemeral_account') {
    // UID-based / drush uli / ephemeral-role auth is permitted only on local/disposable.
    if (env.class !== 'local') {
      return fail(actor_type, env.id, env.class, 'ENVIRONMENT_NOT_ALLOWLISTED',
        'Ephemeral-account authentication is only permitted on local/disposable environments.');
    }
    if (!(env.drivers ?? []).includes('drush_uli')) {
      return fail(actor_type, env.id, env.class, 'DRIVER_UNAVAILABLE',
        `No ephemeral-account driver is enabled for environment '${env.id}'. Enable "drush_uli".`);
    }
    if (!actorId) {
      return fail(actor_type, env.id, env.class, 'ACCOUNT_NOT_CONFIGURED',
        'actor_id (uid or username) is required for an ephemeral_account actor.');
    }
    return {
      ok: true,
      actor_type,
      provenance: 'ephemeral_account',
      role: null,
      environment_id: env.id,
      environment_class: env.class,
      plan: { kind: 'drush_uli', actor_id: actorId },
    };
  }

  // preprovisioned_account — shared non-production only, credentials via secret references.
  if (env.class !== 'shared_non_production') {
    return fail(actor_type, env.id, env.class, 'ENVIRONMENT_NOT_ALLOWLISTED',
      'Pre-provisioned account authentication is only permitted on approved shared non-production environments.');
  }
  const account = env.accounts?.[actorId];
  if (!actorId || !account) {
    return fail(actor_type, env.id, env.class, 'ACCOUNT_NOT_CONFIGURED',
      `No pre-provisioned account named '${actorId}' is configured for environment '${env.id}'.`);
  }
  const username = process.env[account.username_env];
  const password = process.env[account.password_env];
  if (!username || !password) {
    return fail(actor_type, env.id, env.class, 'ACCOUNT_NOT_CONFIGURED',
      `Secret references for account '${actorId}' are not set (${account.username_env} / ${account.password_env}).`);
  }
  return {
    ok: true,
    actor_type,
    provenance: 'preprovisioned_account',
    role: account.role ?? null,
    environment_id: env.id,
    environment_class: env.class,
    plan: { kind: 'preprovisioned', account, username, password },
  };
}

function fail(
  actor_type: ActorType,
  environment_id: string | null,
  environment_class: EnvironmentClass | null,
  failure_code: ActorFailureCode,
  message: string,
): ActorEvaluation {
  return {
    ok: false,
    actor_type,
    provenance: 'unavailable',
    role: null,
    environment_id,
    environment_class,
    failure_code,
    message,
  };
}
