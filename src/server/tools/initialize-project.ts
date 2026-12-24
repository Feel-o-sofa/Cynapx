/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { addToRegistry, ANCHOR_FILE, getProjectHash, isFilesystemRoot, isPathInside, isSystemPath } from '../../utils/paths.js';
import { ToolDeps } from '../tool-dispatcher.js';
import { ToolHandler, ToolResult } from './_types.js';
import { ProgressReporter, NOOP_PROGRESS } from './_progress.js';

/**
 * S-2: refuse system paths and file-system roots BEFORE any file-system write
 * (mkdir, anchor file) or project mount. `addToRegistry` keeps its own
 * isSystemPath guard as a second line of defence; this check uses the same
 * message prefix so callers and tests see one contract.
 */
function assertRegistrablePath(target: string): void {
    if (isSystemPath(target)) {
        const reason = isFilesystemRoot(target) ? ' (file-system root)' : '';
        throw new Error(`Refusing to register system path as a project: ${path.resolve(target)}${reason}`);
    }
}

/**
 * The project directory a call names: `requested`, else the session's `cwd`.
 * H-5: symlinks are resolved before any boundary check.
 */
export function resolveProjectPath(requested: string | undefined, cwd: string): string {
    const target = requested ? path.resolve(cwd, requested) : cwd;
    try {
        return fs.realpathSync(target);
    } catch {
        return target; // does not exist yet
    }
}

// H-6: Sessions of one Host can initialize at the same time, above all when
// they all start again after an update. One after the other, in this order.
let lastInitialization: Promise<unknown> = Promise.resolve();

export const initializeProjectHandler: ToolHandler = {
    execute(args: any, deps: ToolDeps, progress: ProgressReporter = NOOP_PROGRESS): Promise<ToolResult> {
        const result = lastInitialization.then(() => initializeProject(args, deps, progress));
        lastInitialization = result.catch(() => { /* its own caller gets it */ });
        return result;
    }
};

/** The answer after indexing: what the index holds, or that it holds nothing and why. */
function initialized(target: string, deps: ToolDeps): ToolResult {
    const db = deps.workspaceManager.getContextByHash?.(getProjectHash(target))?.dbManager?.getDb();
    const text = `Successfully initialized project at ${target}. Analysis engine is now active.`;
    if (!db) return { content: [{ type: 'text', text }] };
    const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
    const files = count("SELECT COUNT(*) AS n FROM nodes WHERE symbol_type = 'file'");
    const found = files > 0
        ? `Indexed: ${files} files, ${count("SELECT COUNT(*) AS n FROM nodes WHERE symbol_type != 'file'")} symbols, ${count('SELECT COUNT(*) AS n FROM edges')} relationships.`
        : 'The index is empty: no source file of a supported language was found. In a git repository only files that git tracks, or does not ignore, are indexed.';
    return { content: [{ type: 'text', text: `${text} ${found}` }] };
}

async function initializeProject(args: any, deps: ToolDeps, progress: ProgressReporter): Promise<ToolResult> {
    // A-4 (Phase 14-5): coarse progress stages. total=4 (validate → register
    // → index → ready). Only emitted when the caller supplied a progressToken.
    await progress.report(0, 4, 'Validating project path');

    const mode = args.mode ?? 'current';

    if (mode !== 'current' && mode !== 'existing' && mode !== 'custom') {
        return { content: [{ type: 'text', text: `Unknown mode: ${mode}. Valid values: current, existing, custom` }], isError: true };
    }

    const cwd = deps.callerCwd ?? process.cwd();
    const resolvedPath = resolveProjectPath(args.path, cwd);

    if (mode === 'current') {
        // Existing behavior: use args.path resolved or fall back to cwd.
        // Apply boundary check when an explicit path was provided.
        if (args.path) {
            const homeDir = os.homedir();
            const allowed = [homeDir, cwd];
            if (!allowed.some(base => isPathInside(resolvedPath, base))) {
                return { isError: true, content: [{ type: 'text', text: `Path '${resolvedPath}' is outside allowed boundaries (home dir or cwd).` }] };
            }
        }
        const target = resolvedPath;
        assertRegistrablePath(target);
        if (!fs.existsSync(target)) fs.mkdirSync(target, { recursive: true });
        if (args.zero_pollution === false) fs.writeFileSync(path.join(target, ANCHOR_FILE), JSON.stringify({ created_at: new Date().toISOString() }));
        addToRegistry(target);
        await progress.report(1, 4, 'Registered project; indexing source');
        if (deps.onInitialize) await deps.onInitialize(target);
        await progress.report(3, 4, 'Indexing complete; activating engine');
        deps.markReady(true);
        await progress.report(4, 4, 'Project initialized');
        return initialized(target, deps);

    } else if (mode === 'existing') {
        // Re-use existing indexed DB without re-scanning the filesystem.
        // Apply boundary check when an explicit path was provided.
        if (args.path) {
            const homeDir = os.homedir();
            const allowed = [homeDir, cwd];
            if (!allowed.some(base => isPathInside(resolvedPath, base))) {
                return { isError: true, content: [{ type: 'text', text: `Path '${resolvedPath}' is outside allowed boundaries (home dir or cwd).` }] };
            }
        }
        const target = resolvedPath;
        assertRegistrablePath(target);
        // Mount the project but skip full init if DB already has data.
        await deps.workspaceManager.mountProject(target);
        const hash = getProjectHash(target);
        const existingCtx = deps.workspaceManager.getContextByHash(hash);
        if (existingCtx && existingCtx.dbManager) {
            // Already initialized — skip re-indexing
            deps.markReady(true);
            return { content: [{ type: 'text', text: `Project already indexed. Use mode 'current' to re-index.` }] };
        }
        // Not yet initialized — fall through to normal initialization
        if (!fs.existsSync(target)) fs.mkdirSync(target, { recursive: true });
        if (args.zero_pollution === false) fs.writeFileSync(path.join(target, ANCHOR_FILE), JSON.stringify({ created_at: new Date().toISOString() }));
        addToRegistry(target);
        await progress.report(1, 4, 'Registered project; indexing source');
        if (deps.onInitialize) await deps.onInitialize(target);
        await progress.report(3, 4, 'Indexing complete; activating engine');
        deps.markReady(true);
        await progress.report(4, 4, 'Project initialized');
        return initialized(target, deps);

    } else {
        // mode === 'custom'
        // Use args.projectPath / args.path as-is. Skip home/cwd boundary check.
        // Still apply the symlink fix (realpathSync already applied above).
        const target = resolvedPath;
        assertRegistrablePath(target);
        if (!fs.existsSync(target)) fs.mkdirSync(target, { recursive: true });
        if (args.zero_pollution === false) fs.writeFileSync(path.join(target, ANCHOR_FILE), JSON.stringify({ created_at: new Date().toISOString() }));
        addToRegistry(target);
        await progress.report(1, 4, 'Registered project; indexing source');
        if (deps.onInitialize) await deps.onInitialize(target);
        await progress.report(3, 4, 'Indexing complete; activating engine');
        deps.markReady(true);
        await progress.report(4, 4, 'Project initialized');
        return initialized(target, deps);
    }
}
