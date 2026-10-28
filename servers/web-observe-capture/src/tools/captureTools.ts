import { z } from 'zod';
import { buildEnvelope } from '@agent-forge/mcp-core';
import { BrowserManager, type SessionActor } from '../browser/browserManager.js';
import { CaptureResolver } from '../capture/captureResolver.js';
import { compareAgainstBaseline } from '../capture/baselineCompare.js';
import { evaluateActorRequest, loadActorConfig, type ActorType } from '../actor/actorPolicy.js';
import {
  ActorAuthError,
  authenticateWithDrushUli,
  authenticateWithPreprovisionedAccount,
} from '../actor/authDrivers.js';

const browserManager = BrowserManager.getInstance();
const resolver = new CaptureResolver();

export const captureTools: any[] = [
  {
    name: 'open_page_session',
    description:
      'Open headless browser; returns session_id required by all other tools. Use FIRST before any capture/inspect. Do NOT pass raw credentials; production auth prohibited.',
    inputSchema: {
      url: z
        .string()
        .url()
        .refine(
          (val) => {
            try {
              const u = new URL(val);
              if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
              const host = u.hostname.toLowerCase();
              if (host === '169.254.169.254' || host.startsWith('169.254.') || host === 'metadata.google.internal') return false;
              return true;
            } catch {
              return false;
            }
          },
          { message: 'URL must be http or https, and cannot target metadata or link-local addresses.' }
        )
        .describe('Absolute HTTP(S) URL to navigate to.'),
      wait_until: z
        .enum(['load', 'domcontentloaded', 'networkidle', 'commit'])
        .optional()
        .default('networkidle')
        .describe('Navigation wait: load | domcontentloaded | networkidle | commit. Default networkidle.'),
      width: z.number().optional().default(1280).describe('Viewport width in px. Default 1280.'),
      height: z.number().optional().default(720).describe('Viewport height in px. Default 720.'),
      actor_type: z
        .enum(['anonymous', 'ephemeral_account', 'preprovisioned_account'])
        .optional()
        .default('anonymous')
        .describe(
          'Actor contract type. anonymous (default) needs no allowlist. ephemeral_account (local/disposable only) uses a drush one-time login. preprovisioned_account (approved shared non-production only) logs in with secret-referenced QA credentials. Authenticated sessions are prohibited on production.',
        ),
      actor_id: z
        .string()
        .optional()
        .describe(
          'For ephemeral_account: a Drupal uid (numeric) or username. For preprovisioned_account: the account reference name declared in .web-observe-capture.json. Ignored for anonymous. Never pass raw credentials here.',
        ),
    },
    handler: async (args: any) => {
      const actorType = (args.actor_type ?? 'anonymous') as ActorType;
      const evaluation = evaluateActorRequest({
        url: args.url,
        actor_type: actorType,
        actor_id: args.actor_id,
      });

      // A requested-but-unavailable authenticated actor is a coverage limitation, never a
      // silent downgrade to anonymous. Surface the distinct failure code and open nothing.
      if (!evaluation.ok) {
        return buildEnvelope({
          summary: `Actor '${actorType}' unavailable: ${evaluation.failure_code}`,
          data: [
            {
              session_id: null,
              url: args.url,
              actor: {
                actor_type: actorType,
                requested_actor_id: args.actor_id ?? null,
                provenance: 'unavailable',
                status: evaluation.failure_code,
                environment_id: evaluation.environment_id,
                environment_class: evaluation.environment_class,
              },
            },
          ],
          source: 'browser',
          warnings: [evaluation.message ?? `Actor unavailable: ${evaluation.failure_code}`],
        });
      }

      const sessionActor: SessionActor = {
        actor_type: evaluation.actor_type,
        provenance: evaluation.provenance,
        role: evaluation.role,
        environment_id: evaluation.environment_id,
        environment_class: evaluation.environment_class,
      };

      let authenticate: ((page: any) => Promise<void>) | undefined;
      const plan = evaluation.plan;
      if (plan && plan.kind === 'drush_uli') {
        const projectRoot = loadActorConfig().project_root ?? process.env.DRUPAL_ROOT ?? process.cwd();
        authenticate = (page) =>
          authenticateWithDrushUli(page, { projectRoot, actorId: plan.actor_id, targetUrl: args.url });
      } else if (plan && plan.kind === 'preprovisioned') {
        authenticate = (page) =>
          authenticateWithPreprovisionedAccount(page, {
            targetUrl: args.url,
            account: plan.account,
            username: plan.username,
            password: plan.password,
          });
      }

      try {
        const session = await browserManager.openSession(args.url, {
          viewport: { width: args.width, height: args.height },
          wait_until: args.wait_until,
          actor: sessionActor,
          authenticate,
        });
        return buildEnvelope({
          summary: `Opened session ${session.id} at ${args.url} as ${session.actor.provenance}`,
          data: [
            {
              session_id: session.id,
              url: session.url,
              title: await session.page.title(),
              viewport: { width: args.width, height: args.height },
              actor: {
                actor_type: session.actor.actor_type,
                provenance: session.actor.provenance,
                role: session.actor.role,
                environment_id: session.actor.environment_id,
                environment_class: session.actor.environment_class,
              },
            },
          ],
          source: 'browser',
        });
      } catch (error) {
        const status = error instanceof ActorAuthError ? error.code : 'DRIVER_UNAVAILABLE';
        return buildEnvelope({
          summary: `Authentication for '${actorType}' failed: ${status}`,
          data: [
            {
              session_id: null,
              url: args.url,
              actor: {
                actor_type: actorType,
                requested_actor_id: args.actor_id ?? null,
                provenance: 'unavailable',
                status,
                environment_id: evaluation.environment_id,
                environment_class: evaluation.environment_class,
              },
            },
          ],
          source: 'browser',
          warnings: [error instanceof Error ? error.message : String(error)],
        });
      }
    }
  },
  {
    name: 'capture_full_page_screenshot',
    description:
      'Screenshot full scrollable page. Returns PNG image_path in artifacts/. Use when content extends below the fold.',
    inputSchema: {
      session_id: z.string().describe('session_id from open_page_session. UUID string.'),
    },
    handler: async (args: any) => {
      const session = await browserManager.getSession(args.session_id);
      if (!session) throw new Error('Session not found');
      const data = await resolver.fullPage(session.page);
      return buildEnvelope({
        summary: `Full page screenshot saved to ${data.image_path}`,
        data: [data]
      });
    }
  },
  {
    name: 'capture_viewport_screenshot',
    description:
      'Screenshot visible viewport at current scroll position. Returns PNG image_path. Use for above-the-fold or quick visual check.',
    inputSchema: {
      session_id: z.string().describe('session_id from open_page_session. UUID string.'),
    },
    handler: async (args: any) => {
      const session = await browserManager.getSession(args.session_id);
      if (!session) throw new Error('Session not found');
      const data = await resolver.viewport(session.page);
      return buildEnvelope({
        summary: `Viewport screenshot saved to ${data.image_path}`,
        data: [data]
      });
    }
  },
  {
    name: 'capture_region_screenshot',
    description:
      'Screenshot one element or pixel rectangle. Returns PNG image_path and bounds. Prefer selector; use x/y/width/height when element has no selector.',
    inputSchema: {
      session_id: z.string().describe('session_id from open_page_session. UUID string.'),
      selector: z.string().optional().describe('CSS selector of element to capture. Takes precedence over coordinates.'),
      x: z.number().optional().describe('Clip origin X in px. Requires y; ignored when selector matches.'),
      y: z.number().optional().describe('Clip origin Y in px. Requires x; ignored when selector matches.'),
      width: z.number().optional().describe('Clip width in px. Default 100 when using coordinates.'),
      height: z.number().optional().describe('Clip height in px. Default 100 when using coordinates.'),
    },
    handler: async (args: any) => {
      const session = await browserManager.getSession(args.session_id);
      if (!session) throw new Error('Session not found');
      const data = await resolver.region(session.page, args);
      return buildEnvelope({
        summary: `Region screenshot (${data.source}) saved to ${data.image_path}`,
        data: [data]
      });
    }
  },
  {
    name: 'inspect_dom_excerpt',
    description:
      'Truncated HTML for one CSS selector. Returns excerpt and truncated flag. Use for targeted markup checks. Do NOT use for full-page HTML dumps or theme registry answers.',
    inputSchema: {
      session_id: z.string().describe('session_id from open_page_session. UUID string.'),
      selector: z.string().optional().default('body').describe('CSS selector of element. Default body.'),
      max_chars: z.number().optional().default(2000).describe('Max HTML character count before truncate. Default 2000.'),
      include_outer_html: z
        .boolean()
        .optional()
        .default(false)
        .describe('true = outerHTML (element + children); false = innerHTML. Default false.'),
    },
    handler: async (args: any) => {
      const session = await browserManager.getSession(args.session_id);
      if (!session) throw new Error('Session not found');
      const data = await resolver.domExcerpt(session.page, args);
      return buildEnvelope({
        summary: data.found ? `Excerpt for ${args.selector} (${data.excerpt.length} chars)` : `Selector ${args.selector} not found`,
        data: [data]
      });
    }
  },
  {
    name: 'inspect_layout',
    description:
      'Bounding boxes + computed visibility styles for selectors. Use for overlap/spacing/hidden-element bugs. Do NOT use for Twig suggestion order.',
    inputSchema: {
      session_id: z.string().describe('session_id from open_page_session. UUID string.'),
      selectors: z.array(z.string()).describe('CSS selectors to inspect. Each item returns bounds + styles or found:false.'),
    },
    handler: async (args: any) => {
      const session = await browserManager.getSession(args.session_id);
      if (!session) throw new Error('Session not found');
      const data = await resolver.inspectLayout(session.page, args.selectors);
      return buildEnvelope({
        summary: `Inspected layout for ${data.inspected_count} elements.`,
        data: [data]
      });
    }
  },
  {
    name: 'capture_page_snapshot',
    description:
      'Token-efficient DOM outline: tag, id, classes, text_preview per node. Use for page structure overview without raw HTML.',
    inputSchema: {
      session_id: z.string().describe('session_id from open_page_session. UUID string.'),
      max_nodes: z.number().optional().default(100).describe('Max DOM nodes to include. Default 100.'),
    },
    handler: async (args: any) => {
      const session = await browserManager.getSession(args.session_id);
      if (!session) throw new Error('Session not found');
      const data = await resolver.pageSnapshot(session.page, args);
      return buildEnvelope({
        summary: data.summary,
        data: [data]
      });
    }
  },
  {
    name: 'compare_screenshot_baseline',
    description:
      'Perceptual PNG diff vs baseline_path → diff_percentage + PASS/FAIL/BLOCKED. Missing baseline = BLOCKED never PASS. Use for visual regression evidence. Do NOT use capture_* alone as PASS proof.',
    inputSchema: {
      session_id: z.string().describe('session_id from open_page_session.'),
      baseline_path: z.string().describe('Absolute file path to baseline reference PNG image.'),
      tolerance: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .default(0.05)
        .describe('Aggregate diff tolerance (0..1). PASS only when dimensions match and diff ratio <= tolerance. Default 0.05.'),
      full_page: z
        .boolean()
        .optional()
        .default(false)
        .describe('Capture the full scrollable page instead of just the viewport before comparing. Default false.'),
    },
    handler: async (args: any) => {
      const session = await browserManager.getSession(args.session_id);
      if (!session) throw new Error('Session not found');

      const currentCapture = args.full_page
        ? await resolver.fullPage(session.page)
        : await resolver.viewport(session.page);

      const result = compareAgainstBaseline(currentCapture.image_path, args.baseline_path, {
        tolerance: args.tolerance,
      });

      const browserVersion = browserManager.getBrowserVersion();
      const warnings: string[] = [];
      if (result.reason) warnings.push(result.reason);
      if (result.verdict === 'BLOCKED') {
        warnings.push('Comparison is BLOCKED and cannot be promoted to PASS.');
      }

      return buildEnvelope({
        summary: `Baseline comparison ${result.verdict} (${(result.diff_percentage * 100).toFixed(2)}% diff) for session ${args.session_id}`,
        data: [
          {
            session_id: args.session_id,
            verdict: result.verdict,
            match: result.match,
            diff_percentage: result.diff_percentage,
            diff_pixels: result.diff_pixels,
            total_pixels: result.total_pixels,
            tolerance: result.tolerance,
            dimensions_match: result.dimensions_match,
            current_path: result.current.path,
            baseline_path: result.baseline.path,
            diff_path: result.diff_path,
            viewport: { width: currentCapture.width, height: currentCapture.height },
            baseline_dimensions: { width: result.baseline.width, height: result.baseline.height },
            current_dimensions: { width: result.current.width, height: result.current.height },
            browser: browserVersion,
            platform: process.platform,
            actor: {
              actor_type: session.actor.actor_type,
              provenance: session.actor.provenance,
              role: session.actor.role,
            },
          },
        ],
        source: 'browser',
        warnings: warnings.length ? warnings : undefined,
      });
    }
  },
  {
    name: 'close_page_session',
    description: 'Close browser context and release session resources. Call after all capture/inspect steps are done.',
    inputSchema: {
      session_id: z.string().describe('session_id from open_page_session to close. UUID string.'),
    },
    handler: async (args: any) => {
      const success = await browserManager.closeSession(args.session_id);
      return buildEnvelope({
        summary: success ? `Session ${args.session_id} closed.` : `Session ${args.session_id} not found.`,
        data: [{ session_id: args.session_id, closed: success }]
      });
    }
  }
];
