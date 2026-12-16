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
 * S-3: true only when `endpoint` is a URL whose host is loopback: `localhost`
 * (any case, optional trailing dot), 127.0.0.0/8, or `[::1]`. Fail-closed:
 * anything else — including an unparsable URL, `0.0.0.0` and `[::]` — is
 * remote. WHATWG URL canonicalises IPv4/IPv6 forms (`127.1`, `0x7f.1`,
 * `[0:0::1]`), so the hostname is compared after parsing, never the raw text.
 */
export function isLoopbackEndpoint(endpoint: string): boolean {
    let host: string;
    try {
        host = new URL(endpoint).hostname.toLowerCase();
    } catch {
        return false;
    }
    if (host === 'localhost' || host === 'localhost.') return true;
    if (host === '[::1]') return true;
    return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/**
 * P9-0: Ollama embedding provider. Talks to a local (or remote) Ollama daemon
 * via its `/api/embed` endpoint. Uses native fetch — no SDK dependency.
 */
export class OllamaEmbeddingProvider implements EmbeddingProvider {
    /** S-3: remote unless the endpoint host is loopback. */
    readonly isRemote: boolean;
    private endpoint: string;
    private model: string;
    private dims: number;

    constructor(config: EmbeddingConfig) {
        this.endpoint = config.endpoint ?? 'http://localhost:11434';
        this.model = config.model ?? 'nomic-embed-text';
        this.dims = config.dimensions ?? 768;
        this.isRemote = !isLoopbackEndpoint(this.endpoint);
    }

    async generate(text: string): Promise<number[]> {
        const resp = await fetch(`${this.endpoint}/api/embed`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: this.model, input: text }),
            signal: AbortSignal.timeout(embedTimeoutMs()),
        });
        if (!resp.ok) throw new Error(`Ollama embedding error: ${resp.status}`);
        const data = await resp.json() as any;
        // Ollama /api/embed returns { embeddings: [number[]] }
        return data.embeddings?.[0] ?? [];
    }

    async generateBatch(texts: string[]): Promise<number[][]> {
        // Ollama /api/embed supports input as array
        const resp = await fetch(`${this.endpoint}/api/embed`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: this.model, input: texts }),
            signal: AbortSignal.timeout(embedTimeoutMs()),
        });
        if (!resp.ok) throw new Error(`Ollama embedding error: ${resp.status}`);
        const data = await resp.json() as any;
        return data.embeddings ?? [];
    }

    getDimensions(): number { return this.dims; }
    getModelName(): string { return `ollama/${this.model}`; }
}
