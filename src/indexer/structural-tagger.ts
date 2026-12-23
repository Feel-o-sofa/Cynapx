/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import { CodeNode } from '../types';
import * as path from 'path';
import { isTestFilePath } from './languages/test-spec-helpers';

/** Directory segment (lowercase) → inferred architectural layer. Deepest match wins. */
const DIR_TO_LAYER: ReadonlyMap<string, string> = new Map([
    ['db', 'layer:data'],
    ['repository', 'layer:data'],
    ['repositories', 'layer:data'],
    ['models', 'layer:data'],
    ['server', 'layer:api'],
    ['api', 'layer:api'],
    ['routers', 'layer:api'],
    ['routes', 'layer:api'],
    ['controllers', 'layer:api'],
    ['indexer', 'layer:core'],
    ['engine', 'layer:core'],
    ['services', 'layer:core'],
    ['core', 'layer:core'],
    ['utils', 'layer:utility'],
    ['shared', 'layer:utility'],
    ['lib', 'layer:utility'],
    ['types', 'layer:domain'],
    ['domain', 'layer:domain'],
]);

const TEST_DIR_NAMES = new Set(['test', 'tests', '__tests__']);

/**
 * Top-level project directories that frequently name a whole deployable
 * component/package in multi-part repos (e.g. `server/` alongside `gui/` or
 * `extension/`, `api/` alongside `web/`) rather than a single architectural
 * layer. Skipped only at depth 0 (`i === 0`) when `projectRoot` is known so
 * shared files like `server/app/config.py` or `server/run.py` are not
 * mis-tagged `layer:api`. Workspace subpaths such as `packages/server/config.ts`
 * still match `layer:api` unless overridden via `cynapx.architecture.json`, and
 * nested layer folders (e.g. `src/server/...`, `server/app/routers/...`) still match.
 */
const ROOT_CONTAINER_NAMES = new Set(['server', 'api']);

/**
 * StructuralTagger extracts physical and structural characteristics of symbols.
 */
export class StructuralTagger {
    // Priority for consolidation (lower number = more primitive/fundamental)
    private static ROLE_PRIORITY: Record<string, number> = {
        'role:repository': 1,
        'role:parser': 2,
        'role:server': 3,
        'role:controller': 4,
        'role:service': 5,
        'role:utility': 10
    };

    /**
     * Merges roles from parents into the current node's tags.
     * Consolidates primitive roles and lists distinct roles in parallel.
     */
    public static mergeRoles(currentTags: string[], parentTags: string[]): string[] {
        // If the current node is marked as internal, do not inherit parent roles
        if (currentTags.includes('trait:internal')) {
            return currentTags;
        }

        const tagSet = new Set(currentTags);
        const parentRoles = parentTags.filter(t => t.startsWith('role:'));

        for (const pRole of parentRoles) {
            let shouldAdd = true;
            
            // Check for consolidation with existing roles
            for (const cTag of Array.from(tagSet)) {
                if (!cTag.startsWith('role:')) continue;

                const pPriority = this.ROLE_PRIORITY[pRole] || 99;
                const cPriority = this.ROLE_PRIORITY[cTag] || 99;

                if (pRole === cTag) {
                    shouldAdd = false;
                    break;
                }

                // If they are related (e.g., repository and utility), 
                // keep the more primitive one (lower priority number)
                if (this.isRelated(pRole, cTag)) {
                    if (pPriority < cPriority) {
                        tagSet.delete(cTag);
                        shouldAdd = true;
                    } else {
                        shouldAdd = false;
                    }
                    break;
                }
            }

            if (shouldAdd) tagSet.add(pRole);
        }

        return Array.from(tagSet);
    }

    /**
     * Determines if two roles are related enough to be consolidated.
     * For now, we consolidate 'utility' with anything else.
     */
    private static isRelated(roleA: string, roleB: string): boolean {
        if (roleA === 'role:utility' || roleB === 'role:utility') return true;
        // Add more specific relationship logic here as the role system grows
        return false;
    }

    /**
     * Extracts and assigns baseline tags to a node based on its properties.
     * When `projectRoot` is given, layer detection inspects only path segments
     * beneath `projectRoot` (so parent workspace directories never leak in).
     * Deepest matching directory wins; test files receive no `layer:*` tag.
     */
    public static tagNode(node: CodeNode, projectRoot?: string): string[] {
        // Recompute layer:* from scratch so re_tag_project matches fresh/incremental indexing.
        const tags: Set<string> = new Set((node.tags || []).filter(t => !t.startsWith('layer:')));

        // 1. Layer Detection (deepest matching directory wins; skip test files)
        let dirParts: string[] = [];
        if (projectRoot) {
            const rel = path.relative(projectRoot, node.file_path).replace(/\\/g, '/');
            if (rel && !rel.startsWith('../') && rel !== '..' && !path.isAbsolute(rel)) {
                const dir = path.posix.dirname(rel.toLowerCase());
                if (dir && dir !== '.') dirParts = dir.split('/').filter(Boolean);
            }
        } else {
            const dir = path.posix.dirname(node.file_path.replace(/\\/g, '/').toLowerCase());
            if (dir && dir !== '.') dirParts = dir.split('/').filter(Boolean);
        }

        const isTest = isTestFilePath(node.file_path) || dirParts.some(p => TEST_DIR_NAMES.has(p));
        if (!isTest) {
            for (let i = dirParts.length - 1; i >= 0; i--) {
                if (projectRoot && i === 0 && ROOT_CONTAINER_NAMES.has(dirParts[i])) continue;
                const layer = DIR_TO_LAYER.get(dirParts[i]);
                if (layer) {
                    tags.add(layer);
                    break;
                }
            }
        }

        // 2. Role Detection (based on naming conventions)
        const fullName = node.qualified_name.toLowerCase();
        const symbolPart = fullName.split('#').pop() || '';

        if (symbolPart.includes('repository') || symbolPart.includes('repo')) tags.add('role:repository');
        if (symbolPart.includes('service')) tags.add('role:service');
        if (symbolPart.includes('controller')) tags.add('role:controller');
        if (symbolPart.includes('parser')) tags.add('role:parser');
        if (symbolPart.includes('server')) tags.add('role:server');
        if (symbolPart.includes('util')) tags.add('role:utility');

        // 3. Trait Detection
        if (node.symbol_type === 'interface') tags.add('trait:abstract');
        if (node.modifiers?.some(m => m.toLowerCase().includes('abstract'))) tags.add('trait:abstract');
        if (node.modifiers?.some(m => m.toLowerCase().includes('static'))) tags.add('trait:static');
        if (node.is_generated) tags.add('trait:generated');
        if (node.remote_project_path) tags.add('trait:external');

        // Decorated / annotated definitions (`@app.route`, `@property`, `@Override`,
        // `[HttpGet]`) are invoked by a framework or through dispatch.
        if (node.modifiers?.some(m => m.startsWith('@') || m.startsWith('['))) tags.add('trait:decorated');

        // 4. Visibility & Access Detection
        // The symbol's own name: the last segment of `file#Type.member`.
        const rawSymbolName = (node.qualified_name.split('#').pop() || '').split('.').pop() || '';
        if (node.visibility === 'private' || node.visibility === 'protected' || rawSymbolName.startsWith('_')) {
            tags.add('trait:internal');
        } else if (node.visibility === 'public' || /^[A-Z]/.test(rawSymbolName)) {
            // Treat PascalCase symbols (Classes/Interfaces) or explicit public as public
            tags.add('trait:public');
        }

        // Entry point detection (basic)
        const fileName = node.file_path.toLowerCase();
        if (node.symbol_type === 'file' && (fileName.endsWith('main.ts') || fileName.endsWith('bootstrap.ts') || fileName.endsWith('index.ts'))) {
            tags.add('trait:entrypoint');
        }

        return Array.from(tags);
    }
}
