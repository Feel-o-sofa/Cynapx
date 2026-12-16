/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import { EmbeddingProvider } from '../embedding-manager';
import { EmbeddingConfig } from './index';

/** S-3: default timeout for one embedding HTTP request. */
const DEFAULT_EMBED_TIMEOUT_MS = 30_000;
/** Largest timer delay Node honours; larger values fire after 1 ms. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * S-3: per-request timeout from CYNAPX_EMBED_TIMEOUT_MS; NaN, 0, negative or
 * non-finite values fall back to the 30 s default, and values above the Node
 * timer limit are capped (Node would otherwise fire them after 1 ms). Read per request so it can be changed
 * without rebuilding the provider. A timed-out request rejects, which callers
 * already treat as an embedding failure (search_symbols falls back to keyword
 * results).
 */
function embedTimeoutMs(): number {
    const n = Number(process.env.CYNAPX_EMBED_TIMEOUT_MS);
    if (!Number.isFinite(n) || n <= 0) return DEFAULT_EMBED_TIMEOUT_MS;
    return Math.min(Math.floor(n) || 1, MAX_TIMER_MS);
}

/**
 * P9-0: OpenAI-compatible embedding provider. Talks to any endpoint exposing
 * the `/v1/embeddings` API (OpenAI, Azure OpenAI gateways, LM Studio, vLLM,
 * etc.). Uses native fetch — no SDK dependency.
 */
export class OpenAIEmbeddingProvider implements EmbeddingProvider {
    /** S-3: always treated as remote, whatever the endpoint. */
    readonly isRemote = true;
    private endpoint: string;
    private model: string;
    private apiKey: string;
    private dims: number;

    constructor(config: EmbeddingConfig) {
        this.endpoint = config.endpoint ?? 'https://api.openai.com';
        this.model = config.model ?? 'text-embedding-3-small';
        this.apiKey = config.apiKey ?? process.env.CYNAPX_EMBED_API_KEY ?? '';
        this.dims = config.dimensions ?? 1536;
    }

    async generate(text: string): Promise<number[]> {
        const result = await this.generateBatch([text]);
        return result[0] ?? [];
    }

    async generateBatch(texts: string[]): Promise<number[][]> {
        const resp = await fetch(`${this.endpoint}/v1/embeddings`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${this.apiKey}`,
            },
            body: JSON.stringify({ model: this.model, input: texts }),
            signal: AbortSignal.timeout(embedTimeoutMs()),
        });
        if (!resp.ok) {
            throw new Error(`OpenAI embedding API error: ${resp.status} ${resp.statusText}`);
        }
        const data = await resp.json() as any;
        // OpenAI returns { data: [{ embedding: number[], index: number }, ...] }
        const sorted = (data.data as any[]).sort((a, b) => a.index - b.index);
        return sorted.map((d: any) => d.embedding);
    }

    getDimensions(): number { return this.dims; }
    getModelName(): string { return `openai/${this.model}`; }
}
