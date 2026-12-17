/**
 * What the REST documentation and the interactive shell say must be what the
 * server does: routes, authentication and the tool list.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { openApiSpec } from '../src/server/openapi';
import { InteractiveShell } from '../src/server/interactive-shell';
import { listTools } from '../src/server/tool-dispatcher';
import { getVersion } from '../src/utils/version';

describe('OpenAPI document', () => {
    it('carries the package version', () => {
        expect(openApiSpec.info.version).toBe(getVersion());
    });

    it('documents exactly the routes the server registers', () => {
        const source = fs.readFileSync(path.join(__dirname, '../src/server/api-server.ts'), 'utf8');
        const routes = [...source.matchAll(/this\.app\.(?:get|post|all)\('([^']+)'/g)].map(m => m[1]);
        expect(Object.keys(openApiSpec.paths).sort()).toEqual([...routes, '/api/docs'].sort());
    });

    it('marks only /healthz and /api/docs as open', () => {
        const open = Object.entries(openApiSpec.paths).filter(([, methods]) =>
            Object.values(methods).some((m: any) => m.security && m.security.length === 0)).map(([route]) => route);
        expect(open.sort()).toEqual(['/api/docs', '/healthz']);
    });
});

describe('InteractiveShell', () => {
    afterEach(() => vi.restoreAllMocks());
    const shellFor = (server: object) => new InteractiveShell(server as any) as any;

    it('offers the tools of the session profile', () => {
        expect(shellFor({ toolProfile: 'frontier' }).tools).toEqual(listTools('frontier').map(t => t.name));
        expect(shellFor({ toolProfile: 'full' }).tools).toContain('find_similar_symbols');
        expect(shellFor({ toolProfile: 'frontier' }).tools).toContain('add_annotation');
    });

    it('passes a semantic query with quotes and backslashes through unchanged', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const executeTool = vi.fn().mockResolvedValue({ content: [] });
        const shell = shellFor({ toolProfile: 'full', executeTool });
        shell.start();
        shell.rl.emit('line', '.semantic say "hi" in C:\\tmp');
        await vi.waitFor(() => expect(executeTool).toHaveBeenCalled());
        shell.stop();
        expect(executeTool).toHaveBeenCalledWith('search_symbols', { query: 'say "hi" in C:\\tmp', semantic: true });
    });
});
