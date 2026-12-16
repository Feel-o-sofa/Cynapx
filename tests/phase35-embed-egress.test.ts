/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 *
 * Phase 35 / TASK-020 S-3: code bodies leave the machine only on opt-in.
 *
 * - A remote embedding provider (openai always; ollama unless its endpoint
 *   host is loopback) gets snippets without the `Code:` body unless
 *   CYNAPX_EMBED_SEND_SOURCE=1 (exactly "1").
 * - Bodies are read only from inside the real project root: file paths
 *   outside it and symlinks that point outside it yield no body.
 * - Local providers keep the body (pre-S-3 behaviour).
 *
 * Each "no body" case differs from a matching "body" case in one variable:
 * the remote/opt-in cases keep the file inside the project, and the boundary
 * cases use a setup that would otherwise include the body.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EmbeddingManager, NullEmbeddingProvider, EmbeddingProvider } from '../src/indexer/embedding-manager';
import { OpenAIEmbeddingProvider, OllamaEmbeddingProvider, isLoopbackEndpoint } from '../src/indexer/embedding-providers';
import { Logger } from '../src/utils/logger';
import { CodeNode } from '../src/types';

const BODY_MARKER = 'const secretBodyMarker = 42;';

function makeMockDb() {
    return {
        prepare: vi.fn().mockReturnValue({ get: vi.fn().mockReturnValue(null), all: vi.fn().mockReturnValue([]), run: vi.fn() }),
        exec: vi.fn(),
        transaction: vi.fn().mockImplementation((fn: () => void) => fn),
    } as any;
}

function manager(provider: EmbeddingProvider, projectPath?: string): EmbeddingManager {
    return new EmbeddingManager(makeMockDb(), { getAllNodes: vi.fn().mockReturnValue([]) } as any, provider, undefined, projectPath);
}

function fnNode(filePath: string): CodeNode {
    return {
        qualified_name: 'pkg.secret',
        symbol_type: 'function',
        language: 'typescript',
        file_path: filePath,
        start_line: 1,
        end_line: 1,
        signature: 'secret(): number',
        visibility: 'public' as any,
        is_generated: false,
        last_updated_commit: 'abc',
        version: 1,
    };
}

const openai = () => new OpenAIEmbeddingProvider({ provider: 'openai', apiKey: 'x' });
const ollama = (endpoint: string) => new OllamaEmbeddingProvider({ provider: 'ollama', endpoint });

let root: string;
let project: string;
let outside: string;
let insideFile: string;
let outsideFile: string;

beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-egress-'));
    project = path.join(root, 'project');
    outside = path.join(root, 'outside');
    fs.mkdirSync(project);
    fs.mkdirSync(outside);
    insideFile = path.join(project, 'secret.ts');
    outsideFile = path.join(outside, 'secret.ts');
    fs.writeFileSync(insideFile, `${BODY_MARKER}\n`);
    fs.writeFileSync(outsideFile, `${BODY_MARKER}\n`);
});

afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
});

afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

describe('isLoopbackEndpoint (fail-closed)', () => {
    it.each([
        'http://localhost:11434',
        'http://LOCALHOST.:11434',
        'http://127.0.0.1:11434',
        'http://127.0.0.2',
        'http://127.1',
        'http://[::1]:11434',
        'http://[0:0::1]:11434',
    ])('treats %s as loopback', ep => {
        expect(isLoopbackEndpoint(ep)).toBe(true);
    });

    it.each([
        'http://ollama.example.com:11434',
        'http://0.0.0.0:11434',
        'http://[::]:11434',
        'http://127.0.0.1.evil.example',
        'http://10.0.0.5:11434',
        'localhost:11434',
        'not-a-url',
        '',
    ])('treats %s as remote', ep => {
        expect(isLoopbackEndpoint(ep)).toBe(false);
    });
});

describe('provider isRemote', () => {
    it('openai is always remote, even on a loopback endpoint', () => {
        expect(openai().isRemote).toBe(true);
        expect(new OpenAIEmbeddingProvider({ provider: 'openai', endpoint: 'http://localhost:1234' }).isRemote).toBe(true);
    });

    it('ollama is remote unless its endpoint is loopback; the default endpoint is local', () => {
        expect(new OllamaEmbeddingProvider({ provider: 'ollama' }).isRemote).toBe(false);
        expect(ollama('http://ollama.example.com:11434').isRemote).toBe(true);
    });

    it('providers without the field (null, jina sidecar) count as local', () => {
        expect(new NullEmbeddingProvider().isRemote).toBeUndefined();
    });
});

describe('createSnippet: remote providers need CYNAPX_EMBED_SEND_SOURCE=1', () => {
    it('openai without opt-in: no body, but name and signature are still sent', () => {
        const s = manager(openai(), project).createSnippet(fnNode(insideFile));
        expect(s).not.toContain('Code:');
        expect(s).not.toContain(BODY_MARKER);
        expect(s).toContain('Symbol: pkg.secret');
        expect(s).toContain('Signature: secret(): number');
    });

    it('openai with CYNAPX_EMBED_SEND_SOURCE=1: body included', () => {
        vi.stubEnv('CYNAPX_EMBED_SEND_SOURCE', '1');
        expect(manager(openai(), project).createSnippet(fnNode(insideFile))).toContain(BODY_MARKER);
    });

    it.each(['0', 'true', 'yes', ''])('openai with CYNAPX_EMBED_SEND_SOURCE=%j: no body', value => {
        vi.stubEnv('CYNAPX_EMBED_SEND_SOURCE', value);
        expect(manager(openai(), project).createSnippet(fnNode(insideFile))).not.toContain(BODY_MARKER);
    });

    it('openai with opt-in but no project path: no body', () => {
        vi.stubEnv('CYNAPX_EMBED_SEND_SOURCE', '1');
        expect(manager(openai()).createSnippet(fnNode(insideFile))).not.toContain(BODY_MARKER);
    });

    it.each(['http://[::1]:11434', 'http://127.0.0.2:11434', 'http://LOCALHOST.:11434'])(
        'ollama on loopback %s: body included without opt-in',
        ep => {
            expect(manager(ollama(ep), project).createSnippet(fnNode(insideFile))).toContain(BODY_MARKER);
        },
    );

    it.each(['http://ollama.example.com:11434', 'http://0.0.0.0:11434', 'not-a-url'])(
        'ollama on %s: no body without opt-in',
        ep => {
            expect(manager(ollama(ep), project).createSnippet(fnNode(insideFile))).not.toContain(BODY_MARKER);
        },
    );

    it('logs one warning per remote manager without opt-in, none with opt-in or for local providers', () => {
        const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
        manager(openai(), project);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0][0])).toMatch(/code bodies are not sent; set CYNAPX_EMBED_SEND_SOURCE=1/);
        warn.mockClear();
        manager(ollama('http://localhost:11434'), project);
        manager(new NullEmbeddingProvider(), project);
        vi.stubEnv('CYNAPX_EMBED_SEND_SOURCE', '1');
        manager(openai(), project);
        expect(warn).not.toHaveBeenCalled();
    });
});

describe('createSnippet: project boundary', () => {
    it('local provider without a project path keeps the pre-S-3 behaviour (no boundary)', () => {
        expect(manager(new NullEmbeddingProvider()).createSnippet(fnNode(outsideFile))).toContain(BODY_MARKER);
    });

    it('a file outside the project yields no body (local provider, and remote with opt-in)', () => {
        expect(manager(new NullEmbeddingProvider(), project).createSnippet(fnNode(insideFile))).toContain(BODY_MARKER);
        expect(manager(new NullEmbeddingProvider(), project).createSnippet(fnNode(outsideFile))).not.toContain(BODY_MARKER);
        vi.stubEnv('CYNAPX_EMBED_SEND_SOURCE', '1');
        expect(manager(openai(), project).createSnippet(fnNode(outsideFile))).not.toContain(BODY_MARKER);
    });

    it('a path that climbs out with ".." yields no body', () => {
        const climbing = path.join(project, '..', 'outside', 'secret.ts');
        expect(manager(new NullEmbeddingProvider(), project).createSnippet(fnNode(climbing))).not.toContain(BODY_MARKER);
    });

    // A directory junction needs no privilege on Windows; a plain symlink is
    // the fallback, and the test is skipped only if neither can be created.
    const linkDir = () => path.join(project, 'linked');
    function makeLink(): boolean {
        if (fs.existsSync(linkDir())) return true;
        for (const type of ['junction', 'dir'] as const) {
            try {
                fs.symlinkSync(outside, linkDir(), type);
                return true;
            } catch {
                /* try the next type */
            }
        }
        return false;
    }

    it('a symlink inside the project that points outside yields no body', ctx => {
        if (!makeLink()) ctx.skip();
        const viaLink = path.join(linkDir(), 'secret.ts');
        // Sanity: the file is readable through the link.
        expect(fs.readFileSync(viaLink, 'utf8')).toContain(BODY_MARKER);
        expect(manager(new NullEmbeddingProvider(), project).createSnippet(fnNode(viaLink))).not.toContain(BODY_MARKER);
        vi.stubEnv('CYNAPX_EMBED_SEND_SOURCE', '1');
        expect(manager(openai(), project).createSnippet(fnNode(viaLink))).not.toContain(BODY_MARKER);
    });

    it('a project path that cannot be resolved: remote gets no body, local keeps no-boundary reads', () => {
        const missing = path.join(root, 'no-such-project');
        vi.stubEnv('CYNAPX_EMBED_SEND_SOURCE', '1');
        expect(manager(openai(), missing).createSnippet(fnNode(insideFile))).not.toContain(BODY_MARKER);
        expect(manager(new NullEmbeddingProvider(), missing).createSnippet(fnNode(insideFile))).toContain(BODY_MARKER);
    });
});
