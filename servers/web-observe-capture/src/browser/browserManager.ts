import { chromium, Browser, BrowserContext, Page } from 'playwright';
import { v4 as uuidv4 } from 'uuid';

export interface SessionActor {
  /** anonymous | ephemeral_account | preprovisioned_account */
  actor_type: string;
  /** Identity provenance recorded for traceability. Never a credential. */
  provenance: string;
  /** Logical role label when known (never a credential). */
  role: string | null;
  environment_id: string | null;
  environment_class: string | null;
}

export interface Session {
  id: string;
  context: BrowserContext;
  page: Page;
  url: string;
  createdAt: Date;
  actor: SessionActor;
}

export interface OpenSessionOptions {
  viewport?: { width: number; height: number };
  wait_until?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit';
  actor?: SessionActor;
  /**
   * Optional authentication step run against the fresh page before it navigates to the
   * target URL. It may perform its own navigation (e.g. to a login form or one-time link);
   * it must never return or log credentials.
   */
  authenticate?: (page: Page) => Promise<void>;
}

const ANONYMOUS_ACTOR: SessionActor = {
  actor_type: 'anonymous',
  provenance: 'anonymous',
  role: null,
  environment_id: null,
  environment_class: null,
};

export class BrowserManager {
  private static instance: BrowserManager;
  private browser: Browser | null = null;
  private sessions: Map<string, Session> = new Map();

  private constructor() {}

  static getInstance(): BrowserManager {
    if (!BrowserManager.instance) {
      BrowserManager.instance = new BrowserManager();
    }
    return BrowserManager.instance;
  }

  async ensureBrowser() {
    if (!this.browser) {
      this.browser = await chromium.launch({ headless: true });
    }
    return this.browser;
  }

  async openSession(url: string, options: OpenSessionOptions = {}): Promise<Session> {
    const browser = await this.ensureBrowser();
    const context = await browser.newContext({
      viewport: options.viewport || { width: 1280, height: 720 },
      userAgent: 'Mozilla/5.0 (Forge MCP Server; Browser Observation)',
      ignoreHTTPSErrors: true,
    });

    const page = await context.newPage();

    const validateNavUrl = (targetUrl: string) => {
      const u = new URL(targetUrl);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        throw new Error(`Forbidden protocol '${u.protocol}': only http and https are permitted.`);
      }
      const host = u.hostname.toLowerCase();
      if (host === '169.254.169.254' || host.startsWith('169.254.') || host === 'metadata.google.internal') {
        throw new Error('Access to link-local/cloud metadata addresses is prohibited.');
      }
    };

    validateNavUrl(url);

    await page.route('**', (route) => {
      try {
        validateNavUrl(route.request().url());
        route.continue();
      } catch {
        route.abort('blockedbyclient');
      }
    });

    try {
      if (options.authenticate) {
        await options.authenticate(page);
      }
      await page.goto(url, { waitUntil: options.wait_until || 'networkidle' });
    } catch (error) {
      // Tear down the context so a failed authenticated open never leaves a dangling,
      // partially-authenticated session behind.
      await context.close().catch(() => undefined);
      throw error;
    }

    const sessionId = uuidv4();
    const session: Session = {
      id: sessionId,
      context,
      page,
      url,
      createdAt: new Date(),
      actor: options.actor ?? ANONYMOUS_ACTOR,
    };

    this.sessions.set(sessionId, session);
    return session;
  }

  async getSession(sessionId: string): Promise<Session | undefined> {
    return this.sessions.get(sessionId);
  }

  getBrowserVersion(): { name: string; version: string } {
    return {
      name: 'chromium',
      version: this.browser?.version() ?? 'unknown',
    };
  }

  async closeSession(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (session) {
      await session.context.close();
      this.sessions.delete(sessionId);
      return true;
    }
    return false;
  }

  async shutdown() {
    for (const id of this.sessions.keys()) {
      await this.closeSession(id);
    }
    if (this.browser) {
      await this.browser.close();
      this.browser = null;
    }
  }
}
