/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 *
 * Phase 12-8: boundary-validation matrix for the initialize_project tool
 * (diagnostic-v9 §5 "initialize-project 경계 검증" test gap).
 *
 * Covers mode (current / existing / custom) × path (allowed / denied):
 *   - current/existing: explicit paths must live under home dir or cwd.
 *   - custom: home/cwd boundary check is skipped, but system paths are
 *     still rejected via isSystemPath().
 *
 * S-2 (Phase 35): the system-path / file-system-root check now runs BEFORE any
 * file-system write (mkdir, anchor file) or project mount. System-path samples
 * are platform-specific so the suite never creates C:\etc or C:\usr on Windows.
 *
 * HOME is stubbed to a temp dir so the registry (~/.cynapx/registry.json)
 * and any anchor files are written into a throwaway sandbox.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { executeTool, ToolDeps } from '../src/server/tool-dispatcher';
import { isFilesystemRoot, isSystemPath, readRegistry } from '../src/utils/paths';

const IS_WIN = process.platform === 'win32';

// S-2: ESM module namespaces cannot be spied on, so `fs` is mocked file-wide
// with passthrough wrappers. While `fsBlock.active` is true the wrappers record
// the call and do NOT touch the disk.
const fsBlock = vi.hoisted(() => ({ active: false, calls: [] as string[] }));
vi.mock('fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('fs')>();
    const wrap = (name: 'mkdirSync' | 'writeFileSync') => (...args: any[]) => {
        if (fsBlock.active) {
            fsBlock.calls.push(name);
            return undefined;
        }
        return (actual[name] as any)(...args);
    };
    const overrides = { mkdirSync: wrap('mkdirSync'), writeFileSync: wrap('writeFileSync') };
    return { ...actual, ...overrides, default: { ...actual, ...overrides } };
});

/** An existing top-level system directory on this platform. */
const SYS_DIR = IS_WIN ? 'C:\\Windows' : '/etc';
/** An existing nested system directory on this platform. */
const SYS_NESTED = IS_WIN ? 'C:\\Windows\\System32' : '/usr/lib';
/** The file-system root of the current drive. */
const FS_ROOT = path.parse(process.cwd()).root;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeDeps(overrides: Partial<ToolDeps> = {}): ToolDeps {
    const base: ToolDeps = {
        waitUntilReady: vi.fn().mockResolvedValue(undefined),
        getContext: vi.fn().mockReturnValue(null),
        isTerminal: vi.fn().mockReturnValue(false),
        getTerminalCoordinator: vi.fn().mockReturnValue(undefined),
        embeddingProvider: {
            generate: vi.fn().mockResolvedValue([]),
            generateBatch: vi.fn().mockResolvedValue([]),
            getDimensions: vi.fn().mockReturnValue(0),
            getModelName: vi.fn().mockReturnValue('mock'),
        },
        workspaceManager: {
            getAllContexts: vi.fn().mockReturnValue([]),
            mountProject: vi.fn().mockResolvedValue(undefined),
            getContextByHash: vi.fn().mockReturnValue(undefined),
        } as any,
        remediationEngine: {} as any,
        onInitialize: vi.fn().mockResolvedValue(undefined),
        onPurge: undefined,
        markReady: vi.fn(),
        getIsInitialized: vi.fn().mockReturnValue(false),
        setIsInitialized: vi.fn(),
    };
    return { ...base, ...overrides };
}

let fakeHome: string;
let outsideDir: string;

beforeEach(() => {
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-init-home-'));
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-init-outside-'));
    // Point os.homedir() (and therefore the registry + boundary check) at the sandbox.
    vi.stubEnv('HOME', fakeHome);
    vi.stubEnv('USERPROFILE', fakeHome);
});

afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(fakeHome, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// isSystemPath() — guard primitive used by all registration paths
// ---------------------------------------------------------------------------

describe('isSystemPath', () => {
    it.skipIf(IS_WIN)('flags POSIX OS-managed directories', () => {
        expect(isSystemPath('/etc')).toBe(true);
        expect(isSystemPath('/etc/nginx')).toBe(true);
        expect(isSystemPath('/usr/lib/foo')).toBe(true);
        expect(isSystemPath('/proc/1')).toBe(true);
        expect(isSystemPath('/bin')).toBe(true);
    });

    it.runIf(IS_WIN)('flags Windows system directories on every drive', () => {
        expect(isSystemPath('C:\\Windows')).toBe(true);
        expect(isSystemPath('c:\\windows\\system32')).toBe(true);
        expect(isSystemPath('C:\\Program Files\\x')).toBe(true);
        expect(isSystemPath('C:\\Program Files (x86)')).toBe(true);
        expect(isSystemPath('C:\\ProgramData\\foo')).toBe(true);
        expect(isSystemPath('D:\\Windows')).toBe(true);
        expect(isSystemPath('E:\\Program Files\\app')).toBe(true);
    });

    it.runIf(IS_WIN)('does not treat POSIX prefixes as system paths on Windows (C:\\etc)', () => {
        expect(isSystemPath('/etc')).toBe(false);
        expect(isSystemPath('C:\\etc')).toBe(false);
        expect(isSystemPath('C:\\usr\\lib')).toBe(false);
    });

    it.runIf(IS_WIN)('does not false-positive on prefix-similar Windows paths', () => {
        expect(isSystemPath('C:\\WindowsCustom')).toBe(false);
        expect(isSystemPath('C:\\Program Files Extra\\x')).toBe(false);
        expect(isSystemPath('C:\\Users\\me\\Windows')).toBe(false);
    });

    it.runIf(IS_WIN)('honours %SystemRoot% / %ProgramFiles% on a non-standard location', () => {
        vi.stubEnv('SystemRoot', 'Z:\\OS\\Win\\');
        vi.stubEnv('ProgramFiles', '  ');
        expect(isSystemPath('Z:\\OS\\Win')).toBe(true);
        expect(isSystemPath('Z:\\OS\\Win\\System32')).toBe(true);
        expect(isSystemPath('Z:\\OS\\WinX')).toBe(false);
        expect(isSystemPath('Z:\\OS')).toBe(false);
    });

    it.runIf(IS_WIN)('ignores an env var that points at a drive root', () => {
        vi.stubEnv('ProgramData', 'C:\\');
        expect(isSystemPath(fakeHome)).toBe(false);
    });

    it('flags file-system roots', () => {
        expect(isFilesystemRoot(FS_ROOT)).toBe(true);
        expect(isSystemPath(FS_ROOT)).toBe(true);
        if (IS_WIN) {
            expect(isSystemPath('C:\\')).toBe(true);
            expect(isSystemPath('D:\\')).toBe(true);
        } else {
            expect(isSystemPath('/')).toBe(true);
        }
        expect(isFilesystemRoot(fakeHome)).toBe(false);
    });

    it('allows user-writable directories (home, tmp)', () => {
        expect(isSystemPath(fakeHome)).toBe(false);
        expect(isSystemPath(path.join(os.tmpdir(), 'some-project'))).toBe(false);
        expect(isSystemPath(process.cwd())).toBe(false);
    });

    it.skipIf(IS_WIN)('does not false-positive on prefix-similar paths (/etcetera)', () => {
        expect(isSystemPath('/etcetera/project')).toBe(false);
        expect(isSystemPath('/usrland')).toBe(false);
    });
});

// ---------------------------------------------------------------------------
// mode validation
// ---------------------------------------------------------------------------

describe('initialize_project: mode validation', () => {
    it('rejects an unknown mode with isError', async () => {
        const deps = makeDeps();
        const result = await executeTool('initialize_project', { path: fakeHome, mode: 'hacker' }, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/Unknown mode/i);
        expect(deps.onInitialize).not.toHaveBeenCalled();
    });
});

// ---------------------------------------------------------------------------
// mode=current — boundary matrix
// ---------------------------------------------------------------------------

describe('initialize_project: zero pollution', () => {
    it('writes nothing into the project when zero_pollution is omitted (its default is true)', async () => {
        const target = path.join(fakeHome, 'proj-clean');
        fs.mkdirSync(target, { recursive: true });
        const result = await executeTool('initialize_project', { path: target, mode: 'current' }, makeDeps());
        expect(result.isError).toBeUndefined();
        expect(fs.readdirSync(target)).toEqual([]);
    });

    it('writes the anchor only when zero_pollution is false', async () => {
        const target = path.join(fakeHome, 'proj-anchored');
        fs.mkdirSync(target, { recursive: true });
        await executeTool('initialize_project', { path: target, mode: 'current', zero_pollution: false }, makeDeps());
        expect(fs.readdirSync(target)).toEqual(['.cynapx-config']);
    });
});

describe('initialize_project: mode=current', () => {
    it('allows a path under the home directory and runs full init', async () => {
        const target = path.join(fakeHome, 'proj-a');
        const deps = makeDeps();
        const result = await executeTool(
            'initialize_project',
            { path: target, mode: 'current', zero_pollution: true },
            deps
        );
        expect(result.isError).toBeUndefined();
        expect(result.content[0].text).toMatch(/Successfully initialized/i);
        expect(deps.onInitialize).toHaveBeenCalledWith(target);
        expect(deps.markReady).toHaveBeenCalledWith(true);
        // Registered in the (sandboxed) central registry
        expect(readRegistry().some(p => p.path === target)).toBe(true);
    });

    it('allows a path under cwd', async () => {
        // cwd itself is always inside the allowed boundary
        const target = process.cwd();
        const deps = makeDeps();
        const result = await executeTool(
            'initialize_project',
            { path: target, mode: 'current', zero_pollution: true },
            deps
        );
        expect(result.isError).toBeUndefined();
        expect(deps.onInitialize).toHaveBeenCalledOnce();
    });

    it('denies a path outside home and cwd', async () => {
        const target = path.join(outsideDir, 'proj-b');
        const deps = makeDeps();
        const result = await executeTool(
            'initialize_project',
            { path: target, mode: 'current', zero_pollution: true },
            deps
        );
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/outside allowed boundaries/i);
        expect(deps.onInitialize).not.toHaveBeenCalled();
        expect(deps.markReady).not.toHaveBeenCalled();
        expect(fs.existsSync(target)).toBe(false);
    });

    it('denies a system path (outside boundary in current mode)', async () => {
        const deps = makeDeps();
        const result = await executeTool(
            'initialize_project',
            { path: SYS_DIR, mode: 'current', zero_pollution: true },
            deps
        );
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/outside allowed boundaries/i);
        expect(deps.onInitialize).not.toHaveBeenCalled();
    });
});

// ---------------------------------------------------------------------------
// mode=existing — boundary matrix + indexed-DB reuse
// ---------------------------------------------------------------------------

describe('initialize_project: mode=existing', () => {
    it('denies a path outside home and cwd', async () => {
        const target = path.join(outsideDir, 'proj-c');
        const deps = makeDeps();
        const result = await executeTool(
            'initialize_project',
            { path: target, mode: 'existing', zero_pollution: true },
            deps
        );
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/outside allowed boundaries/i);
        expect((deps.workspaceManager.mountProject as any)).not.toHaveBeenCalled();
        expect(deps.onInitialize).not.toHaveBeenCalled();
    });

    it('allows an in-boundary path and reuses an already-indexed DB (skips onInitialize)', async () => {
        const target = path.join(fakeHome, 'proj-indexed');
        fs.mkdirSync(target, { recursive: true });
        const deps = makeDeps({
            workspaceManager: {
                getAllContexts: vi.fn().mockReturnValue([]),
                mountProject: vi.fn().mockResolvedValue(undefined),
                // Simulate an existing engine context with an open DB
                getContextByHash: vi.fn().mockReturnValue({ dbManager: {} }),
            } as any,
        });
        const result = await executeTool(
            'initialize_project',
            { path: target, mode: 'existing', zero_pollution: true },
            deps
        );
        expect(result.isError).toBeUndefined();
        expect(result.content[0].text).toMatch(/already indexed/i);
        expect(deps.workspaceManager.mountProject).toHaveBeenCalledWith(target);
        expect(deps.onInitialize).not.toHaveBeenCalled();
        expect(deps.markReady).toHaveBeenCalledWith(true);
    });

    it('allows an in-boundary path and falls through to full init when no DB exists', async () => {
        const target = path.join(fakeHome, 'proj-fresh');
        const deps = makeDeps(); // getContextByHash → undefined
        const result = await executeTool(
            'initialize_project',
            { path: target, mode: 'existing', zero_pollution: true },
            deps
        );
        expect(result.isError).toBeUndefined();
        expect(result.content[0].text).toMatch(/Successfully initialized/i);
        expect(deps.onInitialize).toHaveBeenCalledWith(target);
        expect(deps.markReady).toHaveBeenCalledWith(true);
    });
});

// ---------------------------------------------------------------------------
// mode=custom — boundary check skipped, but system paths still blocked
// ---------------------------------------------------------------------------

describe('initialize_project: mode=custom', () => {
    it('allows a non-system path outside home/cwd (no boundary check)', async () => {
        const target = path.join(outsideDir, 'proj-custom');
        const deps = makeDeps();
        const result = await executeTool(
            'initialize_project',
            { path: target, mode: 'custom', zero_pollution: true },
            deps
        );
        expect(result.isError).toBeUndefined();
        expect(result.content[0].text).toMatch(/Successfully initialized/i);
        expect(deps.onInitialize).toHaveBeenCalledWith(target);
        expect(readRegistry().some(p => p.path === target)).toBe(true);
    });

    it('still blocks system paths via isSystemPath', async () => {
        const deps = makeDeps();
        await expect(
            executeTool('initialize_project', { path: SYS_DIR, mode: 'custom', zero_pollution: true }, deps)
        ).rejects.toThrow(/Refusing to register system path/i);
        expect(deps.onInitialize).not.toHaveBeenCalled();
        expect(deps.markReady).not.toHaveBeenCalled();
        expect(readRegistry().some(p => p.path.toLowerCase() === path.resolve(SYS_DIR).toLowerCase())).toBe(false);
    });

    it('blocks nested system paths too', async () => {
        const deps = makeDeps();
        await expect(
            executeTool('initialize_project', { path: SYS_NESTED, mode: 'custom', zero_pollution: true }, deps)
        ).rejects.toThrow(/Refusing to register system path/i);
        expect(deps.onInitialize).not.toHaveBeenCalled();
    });

    it('blocks the file-system root', async () => {
        const deps = makeDeps();
        await expect(
            executeTool('initialize_project', { path: FS_ROOT, mode: 'custom', zero_pollution: false }, deps)
        ).rejects.toThrow(/Refusing to register system path.*file-system root/i);
        expect(deps.onInitialize).not.toHaveBeenCalled();
    });
});

// ---------------------------------------------------------------------------
// S-2: the guard runs before ANY file-system write or project mount
// ---------------------------------------------------------------------------

describe('initialize_project: system-path guard runs before writes (S-2)', () => {
    afterEach(() => {
        fsBlock.active = false;
        fsBlock.calls.length = 0;
        vi.restoreAllMocks();
    });

    it('refuses a non-existent system sub-path without calling mkdirSync/writeFileSync', async () => {
        const rand = Math.random().toString(36).slice(2, 10);
        const target = IS_WIN
            ? `C:\\Windows\\cynapx-nonexistent-${rand}`
            : `/usr/lib/cynapx-nonexistent-${rand}`;
        // The fs mock never calls through while active: even if the guard
        // regressed, nothing would be created on disk.
        fsBlock.active = true;
        const deps = makeDeps();
        await expect(
            executeTool('initialize_project', { path: target, mode: 'custom', zero_pollution: false }, deps)
        ).rejects.toThrow(/Refusing to register system path/i);
        fsBlock.active = false;
        expect(fsBlock.calls).toEqual([]);
        expect(deps.onInitialize).not.toHaveBeenCalled();
    });

    it('sanity: the fs mock does record writes when the guard passes', async () => {
        const target = path.join(fakeHome, 'proj-fs-mock-sanity');
        fsBlock.active = true;
        // The registry's atomic rename fails because its temp file was never
        // written (blocked) — that error is expected and irrelevant here.
        await executeTool('initialize_project', { path: target, mode: 'custom', zero_pollution: false }, makeDeps())
            .catch(() => undefined);
        fsBlock.active = false;
        expect(fsBlock.calls).toContain('mkdirSync');
        expect(fsBlock.calls).toContain('writeFileSync');
    });

    it('mode=existing checks the path before mountProject', async () => {
        // cwd is inside the allowed boundary; make the guard see it as a system path
        // by pointing cwd at the file-system root.
        const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(FS_ROOT);
        const deps = makeDeps();
        await expect(
            executeTool('initialize_project', { mode: 'existing' }, deps)
        ).rejects.toThrow(/Refusing to register system path/i);
        expect(cwdSpy).toHaveBeenCalled();
        expect(deps.workspaceManager.mountProject).not.toHaveBeenCalled();
        expect(deps.onInitialize).not.toHaveBeenCalled();
    });
});
