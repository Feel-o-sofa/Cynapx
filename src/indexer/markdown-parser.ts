/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import { CodeParser, DeltaGraph, RawCodeEdge } from './types';
import { CodeNode } from '../types';
import * as fs from 'fs';
import { calculateChecksum } from '../utils/checksum';
import { toCanonical } from '../utils/paths';

/**
 * Unicode-preserving slug for Markdown headings (`## 다음 세션 — 목표` → `다음-세션-목표`).
 * Purely ASCII headings produce the exact same slug as before.
 */
export function markdownHeadingSlug(title: string): string {
    return title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/(^-|-$)/g, '');
}

/** Previous ASCII-only heading slug, used to keep annotations attached across slug upgrades. */
export function legacyAsciiHeadingSlug(title: string): string {
    return title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
}

/**
 * The name an annotation of a heading may still have under the old ASCII-only
 * slug: only when no other heading of the file has that old slug and nothing
 * is named so now, since otherwise it is not known which heading was meant.
 * `siblings` are the nodes of the same file, the heading itself included.
 */
export function legacyHeadingQname(
    section: { qualified_name: string; file_path: string; symbol_type: string; language?: string; signature?: string },
    siblings: ReadonlyArray<{ qualified_name: string; symbol_type: string; signature?: string }>
): string | undefined {
    if (section.symbol_type !== 'section' || section.language !== 'markdown' || !section.signature) return undefined;
    const slug = legacyAsciiHeadingSlug(section.signature);
    if (!slug) return undefined;
    const legacy = `${toCanonical(section.file_path)}#${slug}`;
    if (legacy === section.qualified_name || siblings.some(s => s.qualified_name === legacy)) return undefined;
    const sharing = siblings.filter(s => s.symbol_type === 'section' && s.signature !== undefined && legacyAsciiHeadingSlug(s.signature) === slug);
    return sharing.length === 1 ? legacy : undefined;
}

/**
 * Whether the index was built after headings kept non-ASCII letters in their
 * slugs (a rebuild of the whole index records it). From then on an annotation
 * under the old slug is left alone: it may belong to a heading that was deleted.
 */
export function headingSlugsUpgraded(db: { prepare(sql: string): { get(...args: unknown[]): unknown } }): boolean {
    return !!db.prepare("SELECT 1 FROM index_metadata WHERE key = 'heading_slug_rule'").get();
}

export class MarkdownParser implements CodeParser {
    public supports(filePath: string): boolean {
        return filePath.endsWith('.md') || filePath.endsWith('.mdx');
    }

    public async parse(filePath: string, commit: string, version: number): Promise<DeltaGraph> {
        const nodes: CodeNode[] = [];
        const edges: RawCodeEdge[] = [];
        const content = fs.readFileSync(filePath, 'utf8');
        const lines = content.split('\n');
        const fileQname = toCanonical(filePath);

        nodes.push({
            qualified_name: fileQname,
            symbol_type: 'file',
            language: 'markdown',
            file_path: filePath,
            start_line: 1,
            end_line: lines.length,
            visibility: 'public',
            is_generated: false,
            last_updated_commit: commit,
            version,
            checksum: calculateChecksum(content),
            loc: lines.length
        });

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            // H1 or H2 headers only
            const h1 = line.match(/^#\s+(.+)$/);
            const h2 = line.match(/^##\s+(.+)$/);
            const header = h1 || h2;
            if (!header) continue;
            const title = header[1].trim();
            const slug = markdownHeadingSlug(title) || `section-${i + 1}`;
            const qname = `${fileQname}#${slug}`;
            // Capture the section body: all lines until the next H1/H2 or EOF.
            const bodyLines: string[] = [];
            let j = i + 1;
            while (j < lines.length) {
                const nextLine = lines[j];
                if (nextLine.match(/^#{1,2}\s/)) break;  // stop at next H1/H2
                bodyLines.push(nextLine);
                j++;
            }
            const bodyText = bodyLines.join('\n').trim();

            nodes.push({
                qualified_name: qname,
                symbol_type: 'section',
                language: 'markdown',
                file_path: filePath,
                start_line: i + 1,
                end_line: j,  // section spans until the next header (or EOF)
                visibility: 'public',
                is_generated: false,
                last_updated_commit: commit,
                version,
                signature: title,
                // Store the non-empty body as docstring (max 2000 chars to avoid bloat)
                docstring: bodyText ? bodyText.slice(0, 2000) : undefined
            });
            edges.push({ from_qname: fileQname, to_qname: qname, edge_type: 'contains' as const, dynamic: false });
        }

        return { nodes, edges };
    }
}
