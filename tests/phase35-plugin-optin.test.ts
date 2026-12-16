/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 *
 * Phase 35 / TASK-020 S-1: ~/.cynapx/plugins is loaded only when
 * CYNAPX_ENABLE_PLUGINS=1. Only `.js` files are loaded. With the env var unset
 * and the folder present, one warning is logged.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { createRequire } from 'module';
import { LanguageRegistry, PLUGIN_ENV_VAR } from '../src/indexer/language-registry';
import { Logger } from '../src/utils/logger';

const nodeRequire = createRequire(import.meta.url);

function providerSource(className: string, ext: string): string {
    return `
class ${className} {
    constructor() { this.extensions = ['${ext}']; this.languageName = '${ext}-lang'; }
    getLanguage() { return {}; }
    getQuery() { return ''; }
    mapCaptureToSymbolType() { return 'function'; }
    getDecisionPoints() { return []; }
}
module.exports = { ${className} };
`;
}

let fakeHome: string;
let pluginDir: string;
let jsPlugin: string;
let savedInstance: unknown;

function freshRegistry(): LanguageRegistry {
    (LanguageRegistry as any).instance = undefined;
    return LanguageRegistry.getInstance();
}

beforeEach(() => {
    savedInstance = (LanguageRegistry as any).instance;
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-plugin-home-'));
    vi.stubEnv('HOME', fakeHome);
    vi.stubEnv('USERPROFILE', fakeHome);
    vi.stubEnv(PLUGIN_ENV_VAR, '');
    pluginDir = path.join(fakeHome, '.cynapx', 'plugins');
});

afterEach(() => {
    if (jsPlugin) {
        try { delete nodeRequire.cache[nodeRequire.resolve(jsPlugin)]; } catch { /* not loaded */ }
    }
    (LanguageRegistry as any).instance = savedInstance;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(fakeHome, { recursive: true, force: true });
});

function writePlugins(): void {
    fs.mkdirSync(pluginDir, { recursive: true });
    jsPlugin = path.join(pluginDir, 'dummy-js.js');
    fs.writeFileSync(jsPlugin, providerSource('DummyJsProvider', 'dummyjs'));
    fs.writeFileSync(path.join(pluginDir, 'dummy-ts.ts'), providerSource('DummyTsProvider', 'dummyts'));
}

describe('LanguageRegistry plugin opt-in (S-1)', () => {
    it('does not load plugins when the env var is unset, and warns once', () => {
        writePlugins();
        const warn = vi.spyOn(Logger.prototype, 'warn');
        const registry = freshRegistry();
        expect(registry.getAllExtensions()).not.toContain('dummyjs');
        expect(registry.getAllExtensions()).not.toContain('dummyts');
        const pluginWarnings = warn.mock.calls.filter(c => String(c[0]).includes(PLUGIN_ENV_VAR));
        expect(pluginWarnings).toHaveLength(1);
        // getInstance() again does not re-run the constructor or warn again.
        LanguageRegistry.getInstance();
        expect(warn.mock.calls.filter(c => String(c[0]).includes(PLUGIN_ENV_VAR))).toHaveLength(1);
    });

    it('does not load plugins for any value other than "1"', () => {
        writePlugins();
        vi.stubEnv(PLUGIN_ENV_VAR, 'true');
        expect(freshRegistry().getAllExtensions()).not.toContain('dummyjs');
    });

    it('loads .js plugins and ignores .ts plugins when CYNAPX_ENABLE_PLUGINS=1', () => {
        writePlugins();
        vi.stubEnv(PLUGIN_ENV_VAR, '1');
        const warn = vi.spyOn(Logger.prototype, 'warn');
        const registry = freshRegistry();
        expect(registry.getAllExtensions()).toContain('dummyjs');
        expect(registry.getProvider('x.dummyjs')?.languageName).toBe('dummyjs-lang');
        expect(registry.getAllExtensions()).not.toContain('dummyts');
        expect(warn.mock.calls.filter(c => String(c[0]).includes(PLUGIN_ENV_VAR))).toHaveLength(0);
    });

    it('does not warn when the plugin folder does not exist', () => {
        const warn = vi.spyOn(Logger.prototype, 'warn');
        freshRegistry();
        expect(warn.mock.calls.filter(c => String(c[0]).includes(PLUGIN_ENV_VAR))).toHaveLength(0);
    });
});
