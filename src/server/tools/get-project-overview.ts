/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import * as fs from 'fs';
import * as path from 'path';
import { ToolDeps } from '../tool-dispatcher.js';
import { ToolHandler, ToolResult } from './_types.js';
import { isTestFilePath } from '../../indexer/languages/test-spec-helpers.js';
import { entryPointsOf, isBesideTheProject } from './_entry-points.js';

const MAX_DIR_BUCKETS = 8;
const MAX_DOC_SECTIONS = 8;
const MAX_LANGUAGES = 8;
const MAX_ENTRY_POINTS = 10;
const MAX_DOC_SNIPPET = 180;

/** Truncates text at a word boundary up to `maxLen` characters, appending `…` when cut. */
function truncateSnippet(text: string, maxLen: number): string {
    const trimmed = text.trim();
    if (trimmed.length <= maxLen) return trimmed;
    const cut = trimmed.slice(0, maxLen);
    const lastSpace = cut.search(/\s+\S*$/);
    const body = lastSpace > maxLen * 0.5 ? cut.slice(0, lastSpace) : cut;
    return `${body.trimEnd()}…`;
}

/** Relative forward-slash path from `projectRoot` (or basename if outside/unset). */
function relativeDisplayPath(filePath: string, projectRoot?: string): string {
    if (projectRoot) {
        const rel = path.relative(projectRoot, filePath).replace(/\\/g, '/');
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel;
    }
    return path.basename(filePath);
}

/** Directory bucket up to depth 2 relative to `projectRoot` (`.` for root files). */
function dirBucket(filePath: string, projectRoot?: string): string {
    const rel = relativeDisplayPath(filePath, projectRoot);
    const dir = path.posix.dirname(rel);
    if (!dir || dir === '.') return '.';
    const parts = dir.split('/').filter(Boolean);
    return `${parts.slice(0, 2).join('/')}/`;
}

/**
 * get_project_overview — the "front door" for an AI agent entering an unfamiliar
 * codebase. Returns a token-efficient markdown briefing: project identity, tech
 * stack, scale, architecture layers, entry points, hotspots, semantic clusters,
 * and documentation section headers.
 */
export const getProjectOverviewHandler: ToolHandler = {
    async execute(args: any, deps: ToolDeps): Promise<ToolResult> {
        const ctx = deps.getContext();
        if (!ctx || !ctx.graphEngine) {
            return { isError: true, content: [{ type: 'text', text: 'No active project. Call initialize_project first.' }] };
        }

        const db = ctx.graphEngine.nodeRepo.db;
        const includeClusters = args?.include_clusters !== false;

        // 1. Project metadata from package.json (best-effort)
        let projectMeta = '';
        try {
            const projectRoot = ctx.projectPath;
            if (projectRoot) {
                const pkgPath = path.join(projectRoot, 'package.json');
                if (fs.existsSync(pkgPath)) {
                    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
                    projectMeta = `**${pkg.name || 'Unknown'}** v${pkg.version || '?'}`;
                    if (pkg.description) projectMeta += `\n${pkg.description}`;
                }
            }
        } catch { /* best-effort */ }

        // 2. Tech stack: what the project is written in, not what its tests use as samples
        const languages = new Map<string, { files: number; symbols: number }>();
        const inProject = new Map<string, { files: number; symbols: number }>();
        const seenFiles = new Set<string>();
        // A file counts for the language of its symbols: the file node of a .mjs says typescript, after its parser.
        for (const row of db.prepare(
            "SELECT language, file_path, SUM(symbol_type NOT IN ('file', 'section')) as symbols FROM nodes GROUP BY language, file_path ORDER BY symbols DESC"
        ).all() as { language: string; file_path: string; symbols: number }[]) {
            const isFirst = !seenFiles.has(row.file_path);
            seenFiles.add(row.file_path);
            for (const stats of isBesideTheProject(relativeDisplayPath(row.file_path, ctx.projectPath)) ? [languages] : [languages, inProject]) {
                const stat = stats.get(row.language) ?? { files: 0, symbols: 0 };
                if (isFirst) stat.files++;
                stat.symbols += row.symbols;
                stats.set(row.language, stat);
            }
        }
        const langRows = [...(inProject.size > 0 ? inProject : languages)]
            .filter(([, s]) => s.symbols > 0)
            .sort((a, b) => b[1].symbols - a[1].symbols || a[0].localeCompare(b[0]))
            .slice(0, MAX_LANGUAGES);

        // 3. Size metrics
        const totalNodes = (db.prepare("SELECT COUNT(*) as n FROM nodes WHERE symbol_type NOT IN ('file')").get() as { n: number }).n;
        const totalFiles = (db.prepare("SELECT COUNT(*) as n FROM nodes WHERE symbol_type = 'file'").get() as { n: number }).n;
        const totalEdges = (db.prepare("SELECT COUNT(*) as n FROM edges").get() as { n: number }).n;

        // 3b. Directory layout (always shown, top 8 buckets up to depth 2)
        const layoutRows = db.prepare(
            "SELECT file_path, SUM(CASE WHEN symbol_type = 'file' THEN 1 ELSE 0 END) as files, SUM(CASE WHEN symbol_type != 'file' THEN 1 ELSE 0 END) as symbols FROM nodes WHERE symbol_type != 'section' GROUP BY file_path"
        ).all() as { file_path: string; files: number; symbols: number }[];
        const dirStats = new Map<string, { files: number; symbols: number }>();
        for (const row of layoutRows) {
            const bucket = dirBucket(row.file_path, ctx.projectPath);
            const stat = dirStats.get(bucket) ?? { files: 0, symbols: 0 };
            stat.files += row.files;
            stat.symbols += row.symbols;
            dirStats.set(bucket, stat);
        }
        const topDirs = Array.from(dirStats.entries())
            .sort((a, b) => (b[1].symbols - a[1].symbols) || (b[1].files - a[1].files) || a[0].localeCompare(b[0]))
            .slice(0, MAX_DIR_BUCKETS);

        // 4. Architecture layers from tags (tags are a JSON-array column on nodes)
        const layerRows = db.prepare(
            "SELECT COUNT(*) as count FROM nodes WHERE tags LIKE '%layer:%'"
        ).get() as { count: number };
        const layerBreakdown = db.prepare(
            "SELECT tags FROM nodes WHERE tags LIKE '%layer:%'"
        ).all() as { tags: string }[];
        const layerCounts = new Map<string, number>();
        for (const row of layerBreakdown) {
            try {
                const tags: string[] = JSON.parse(row.tags);
                for (const t of tags) {
                    if (t.startsWith('layer:')) layerCounts.set(t, (layerCounts.get(t) ?? 0) + 1);
                }
            } catch { /* skip malformed */ }
        }

        // 5. Entry points
        const entryPoints = ctx.projectPath ? entryPointsOf(db, ctx.projectPath) : [];

        // 6. Top hotspots (highest fan_in, excluding test files; iterate until 8 found)
        const hotspots: { qualified_name: string; symbol_type: string; file_path: string; fan_in: number }[] = [];
        const hotspotStmt = db.prepare(
            "SELECT qualified_name, symbol_type, file_path, fan_in FROM nodes WHERE fan_in > 0 AND symbol_type NOT IN ('file','section') ORDER BY fan_in DESC"
        );
        for (const row of hotspotStmt.iterate() as IterableIterator<{ qualified_name: string; symbol_type: string; file_path: string; fan_in: number }>) {
            if (isTestFilePath(row.file_path)) continue;
            hotspots.push(row);
            if (hotspots.length >= 8) break;
        }

        // 7. Clusters
        let clusterInfo = '';
        if (includeClusters) {
            const clusters = db.prepare(
                "SELECT name, central_symbol_qname, cluster_type FROM logical_clusters ORDER BY name LIMIT 10"
            ).all() as { name: string; central_symbol_qname: string | null; cluster_type: string | null }[];
            if (clusters.length > 0) {
                clusterInfo = '\n## Logical Clusters\n' + clusters.map(c =>
                    `- **${c.name}** (${c.cluster_type ?? 'general'}): core → \`${c.central_symbol_qname ?? 'unknown'}\``
                ).join('\n');
            }
        }

        // 8. Documentation sections from markdown (README* prioritized, fetch docstrings only for chosen sections)
        const docMeta = db.prepare(
            "SELECT id, file_path, signature FROM nodes WHERE symbol_type = 'section' AND language = 'markdown' AND signature IS NOT NULL ORDER BY qualified_name"
        ).all() as { id: number; file_path: string; signature: string }[];
        const isReadme = (fp: string) => /^readme(\b|[._-])/i.test(path.basename(fp));
        const chosenDocs = [
            ...docMeta.filter(s => isReadme(s.file_path)),
            ...docMeta.filter(s => !isReadme(s.file_path)),
        ].slice(0, MAX_DOC_SECTIONS);
        const docById = new Map<number, string | null>();
        if (chosenDocs.length > 0) {
            const placeholders = chosenDocs.map(() => '?').join(',');
            const docRows = db.prepare(
                `SELECT id, docstring FROM nodes WHERE id IN (${placeholders})`
            ).all(...chosenDocs.map(d => d.id)) as { id: number; docstring: string | null }[];
            for (const r of docRows) docById.set(r.id, r.docstring);
        }
        const docSections = chosenDocs.map(d => ({
            file_path: d.file_path,
            signature: d.signature,
            docstring: docById.get(d.id) ?? null,
        }));

        // Compose the briefing
        const lines: string[] = ['# Project Overview\n'];

        if (projectMeta) lines.push(projectMeta + '\n');

        lines.push(`## Scale\n- ${totalFiles} files · ${totalNodes} symbols · ${totalEdges} relationships`);

        if (langRows.length > 0) {
            lines.push('\n## Tech Stack\n' + langRows.map(([language, s]) => `- **${language}**: ${s.files} files, ${s.symbols} symbols`).join('\n'));
        }

        // Prefer the project's declared architecture intent (P6) when present, so the
        // overview leads with the intended design before directory layout / inferred tags.
        const declaredIntent = ctx.archEngine ? ctx.archEngine.getIntent() : null;
        if (declaredIntent && declaredIntent.layers.length > 0) {
            lines.push('\n## Architecture Layers (declared)');
            for (const layer of declaredIntent.layers) {
                const desc = layer.description ? ` — ${layer.description}` : '';
                lines.push(`- **${layer.name}** (\`${layer.pathPattern}\`)${desc}`);
            }
            const respKeys = Object.keys(declaredIntent.responsibilities);
            if (respKeys.length > 0) {
                lines.push('\n## Layer Responsibilities');
                for (const key of respKeys) {
                    lines.push(`- **${key}**: ${declaredIntent.responsibilities[key]}`);
                }
            }
        }

        if (topDirs.length > 0) {
            lines.push('\n## Directory Layout\n' + topDirs.map(([dir, s]) =>
                `- \`${dir}\` — ${s.files} files, ${s.symbols} symbols`
            ).join('\n'));
        }

        if (!(declaredIntent && declaredIntent.layers.length > 0)) {
            if (layerCounts.size > 0) {
                const sorted = Array.from(layerCounts.entries()).sort((a, b) => b[1] - a[1]);
                lines.push('\n## Architecture Layers (inferred)\n' + sorted.map(([tag, count]) => `- ${tag} (${count} symbols)`).join('\n'));
            } else if (layerRows.count > 0) {
                lines.push(`\n## Architecture Layers (inferred)\n- ${layerRows.count} symbols carry layer tags`);
            }
        }

        if (entryPoints.length > 0) {
            const more = entryPoints.length - MAX_ENTRY_POINTS;
            lines.push('\n## Entry Points\n' + entryPoints.slice(0, MAX_ENTRY_POINTS).map(e => `- \`${e.at}\` (${e.why})`).join('\n')
                + (more > 0 ? `\n- and ${more} more` : ''));
        }

        if (hotspots.length > 0) {
            lines.push('\n## Most-Referenced Symbols\n' + hotspots.map(r => `- \`${r.qualified_name}\` — ${r.fan_in} callers`).join('\n'));
        }

        if (clusterInfo) lines.push(clusterInfo);

        if (docSections.length > 0) {
            lines.push('\n## Documentation Sections');
            for (const sec of docSections) {
                const rel = relativeDisplayPath(sec.file_path, ctx.projectPath);
                lines.push(`\n### ${sec.signature} (\`${rel}\`)`);
                if (sec.docstring) lines.push(truncateSnippet(sec.docstring, MAX_DOC_SNIPPET));
            }
        }

        return {
            content: [{ type: 'text', text: lines.join('\n') }]
        };
    }
};
