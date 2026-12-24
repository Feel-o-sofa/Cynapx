/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import { readRegistry, getCentralStorageDir, getDirSizeMB, DISK_THRESHOLD_MB } from '../../utils/paths.js';
import { ToolDeps } from '../tool-dispatcher.js';
import { ToolHandler, ToolResult } from './_types.js';

export const getSetupContextHandler: ToolHandler = {
    async execute(args: any, deps: ToolDeps): Promise<ToolResult> {
        const registry = readRegistry();
        // Called first, often before any project is registered: there is no
        // active context to read then, and that is the answer, not an error.
        let setupCtx: ReturnType<ToolDeps['getContext']> | undefined;
        try {
            setupCtx = deps.getContext();
        } catch {
            setupCtx = undefined;
        }
        const storageDir = getCentralStorageDir();
        // Without the installed versions in app/: tens of thousands of files, which `compact` does not touch.
        const diskUsageMB = Math.round(getDirSizeMB(storageDir, ['app']) * 10) / 10;
        const diskWarning = diskUsageMB >= DISK_THRESHOLD_MB
            ? `The indexes and backups in ~/.cynapx use ${diskUsageMB.toFixed(1)} MB (threshold: ${DISK_THRESHOLD_MB} MB). Run \`cynapx-admin compact --yes\` to reclaim space.`
            : undefined;

        const payload: Record<string, unknown> = {
            // S-7: decided by whether a project is actually active. getIsInitialized()
            // is already true in PENDING (bootstrap marks the host ready before any
            // project is mounted), which used to report ALREADY_INITIALIZED wrongly.
            status: setupCtx ? 'ALREADY_INITIALIZED' : 'INITIALIZATION_REQUIRED',
            current_path: deps.callerCwd ?? process.cwd(),
            registered_projects: registry,
            embeddings: setupCtx?.updatePipeline?.embeddingsAvailable ? 'enabled' : 'disabled',
            disk_usage_mb: diskUsageMB,
        };
        if (diskWarning) payload['disk_warning'] = diskWarning;

        return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
    }
};
