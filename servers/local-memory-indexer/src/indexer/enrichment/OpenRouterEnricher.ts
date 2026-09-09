import type { AstMetadata } from '../chunking/AstChunker.js';
import { getConfig } from '../../config.js';

export interface EnrichResult {
  summary: string;
  tags: string[];
  /** Ready-to-embed text: [SUMMARY]\n...\n[TAGS]\n...\n[CODE]\n... */
  enriched_text: string;
}

const PROMPT_TEMPLATE = (meta: AstMetadata, code: string) =>
  `You are a code indexing assistant. Analyze the following ${meta.language ?? 'code'} snippet and respond with exactly two sections:\n\n[SUMMARY]\nOne sentence describing what this code does.\n\n[TAGS]\nComma-separated technical tags (language, patterns, libraries, key identifiers). Max 10 tags.\n\n[CODE]\n${code}`;

const SECTION_SUMMARY = /\[SUMMARY\]\s*([\s\S]*?)(?=\[TAGS\]|\[CODE\]|$)/i;
const SECTION_TAGS    = /\[TAGS\]\s*([\s\S]*?)(?=\[CODE\]|$)/i;

/**
 * Pre-embedding enrichment via OpenRouter chat completions.
 * Uses meta-llama/llama-3.2-3b-instruct:free (free tier, fast, sufficient for summary/tags).
 * Returns null on any failure - caller skips enrichment gracefully.
 */
export class OpenRouterEnricher {
  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;
  private readonly model: string;
  private modelAvailable: boolean | null = null;

  constructor(model: string, apiKey?: string, baseUrl?: string) {
    const cfg = getConfig();
    this.model = model;
    this.apiKey = apiKey ?? cfg.openrouterApiKey;
    this.baseUrl = (baseUrl ?? cfg.openrouterBaseUrl).replace(/\/+$/, '');
  }

  async enrich(rawText: string, astMetadata: AstMetadata): Promise<EnrichResult | null> {
    if (!this.apiKey) return null;
    if (!(await this.checkAvailable())) return null;

    const prompt = PROMPT_TEMPLATE(astMetadata, rawText.slice(0, 2000));

    let responseText: string;
    try {
      const res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.apiKey}`,
          'HTTP-Referer': 'https://github.com/agent-forge',
          'X-Title': 'Agent Forge Local Memory Indexer',
        },
        body: JSON.stringify({
          model: this.model,
          messages: [{ role: 'user', content: prompt }],
          temperature: 0,
          max_tokens: 256,
        }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as { choices?: { message?: { content?: string } }[] };
      responseText = json.choices?.[0]?.message?.content ?? '';
    } catch {
      return null;
    }

    return this.parseResponse(responseText, rawText);
  }

  private parseResponse(response: string, rawText: string): EnrichResult | null {
    const summaryMatch = SECTION_SUMMARY.exec(response);
    const tagsMatch    = SECTION_TAGS.exec(response);

    const summary = summaryMatch?.[1]?.trim() ?? '';
    const tagsRaw = tagsMatch?.[1]?.trim() ?? '';
    const tags = tagsRaw
      .split(/[,\n]+/)
      .map((t) => t.trim().toLowerCase())
      .filter((t) => t.length > 0 && t.length < 60)
      .slice(0, 10);

    if (!summary && tags.length === 0) return null;

    const enriched_text = [
      summary ? `[SUMMARY]\n${summary}` : '',
      tags.length ? `[TAGS]\n${tags.join(', ')}` : '',
      `[CODE]\n${rawText}`,
    ]
      .filter(Boolean)
      .join('\n');

    return { summary, tags, enriched_text };
  }

  async isAvailable(): Promise<boolean> {
    return this.checkAvailable();
  }

  private async checkAvailable(): Promise<boolean> {
    if (this.modelAvailable !== null) return this.modelAvailable;
    if (!this.apiKey) { this.modelAvailable = false; return false; }

    // For OpenRouter, we do a minimal chat completion as a health probe.
    // We don't have a /tags endpoint like Ollama - instead just try a tiny request.
    try {
      const res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.apiKey}`,
          'HTTP-Referer': 'https://github.com/agent-forge',
          'X-Title': 'Agent Forge Local Memory Indexer',
        },
        body: JSON.stringify({
          model: this.model,
          messages: [{ role: 'user', content: 'hi' }],
          max_tokens: 1,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      this.modelAvailable = res.ok || res.status === 429; // 429 means reachable but rate limited
    } catch {
      this.modelAvailable = false;
    }

    return this.modelAvailable;
  }
}
