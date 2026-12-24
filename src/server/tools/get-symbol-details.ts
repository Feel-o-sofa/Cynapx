/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import * as fs from 'fs';
import { ToolDeps } from '../tool-dispatcher.js';
import { ToolHandler, ToolResult } from './_types.js';
import { oneLine, symbolNotFoundResult } from './_utils.js';
import type { CodeNode } from '../../types/index.js';
import { legacyHeadingQname, headingSlugsUpgraded } from '../../indexer/markdown-parser.js';

/** Source longer than this is cut to its first lines, and what is defined inside is listed. */
const MAX_SOURCE_LINES = 100;
const FIRST_LINES = 50;
const MAX_MEMBERS = 80;

/** A stored name is lowercase; the source has it as written, on its first line or below a decorator or comment. */
function asWritten(name: string, startLine: number, lines: string[]): string {
    const at = lines.slice(startLine - 1, startLine + 9).join('\n');
    const index = at.toLowerCase().indexOf(name);
    return index < 0 ? name : at.slice(index, index + name.length);
}

/** What a class, a file or a long function defines directly, with where to read it. */
function membersOf(node: CodeNode, inFile: CodeNode[], lines: string[]): string {
    const prefix = node.symbol_type === 'file' ? `${node.qualified_name}#` : `${node.qualified_name}.`;
    const members = inFile
        .filter(n => n.qualified_name.startsWith(prefix) && !n.qualified_name.slice(prefix.length).includes('.'))
        .sort((a, b) => a.start_line - b.start_line);
    if (members.length === 0) return '';
    const more = members.length - MAX_MEMBERS;
    return `\n#### Defined Inside (${members.length}):\n` + members.slice(0, MAX_MEMBERS).map(m =>
        `- \`${asWritten(m.qualified_name.slice(prefix.length), m.start_line, lines)}\` (${m.symbol_type}, line ${m.start_line}-${m.end_line})${m.signature ? ` ${oneLine(m.signature, 160)}` : ''}\n`).join('')
        + (more > 0 ? `- (+${more} more)\n` : '');
}

export const getSymbolDetailsHandler: ToolHandler = {
    async execute(args: any, deps: ToolDeps): Promise<ToolResult> {
        // M-4: validate args.qualified_name is a string
        if (typeof args.qualified_name !== 'string' || args.qualified_name.trim() === '') {
            return { isError: true, content: [{ type: 'text', text: 'Invalid argument: qualified_name must be a non-empty string.' }] };
        }
        // C-1: null guard for context
        const ctx = deps.getContext();
        if (!ctx || !ctx.graphEngine) {
            return { isError: true, content: [{ type: 'text', text: 'No active project. Call initialize_project first.' }] };
        }
        const node = ctx.graphEngine.getNodeByQualifiedName(args.qualified_name);
        if (!node) return symbolNotFoundResult(args.qualified_name, ctx.graphEngine);

        if (args.summary_only) return { content: [{ type: "text", text: JSON.stringify({ qname: node.qualified_name, type: node.symbol_type, metrics: { loc: node.loc, cyclomatic: node.cyclomatic, fan_in: node.fan_in, fan_out: node.fan_out } }, null, 2) }] };

        let text = `### Symbol: ${node.qualified_name}\n`;
        text += `- **Type**: ${node.symbol_type}\n`;
        if (node.signature) text += `- **Signature**: ${node.signature}\n`;
        if (node.docstring) text += `- **Docstring**: ${node.docstring}\n`;
        text += `- **File**: ${node.file_path} (line ${node.start_line}-${node.end_line})\n`;

        // L-2: tags is always string[] | undefined per type definition — Array.isArray branch removed
        if (node.tags && node.tags.length > 0) {
            text += `- **Structural Tags**: ${node.tags.join(', ')}\n`;
        }

        if (node.history && node.history.length > 0) {
            text += `\n#### Historical Evidence (latest commits of the file; get_symbol_history has those of the symbol):\n`;
            node.history.slice(0, 3).forEach(commit => {
                text += `- **[${commit.hash.substring(0, 7)}]** ${commit.message} (by ${commit.author})\n`;
            });
        }

        // Surface annotations (also match legacy ASCII heading slug for Markdown sections)
        const db = ctx.graphEngine.nodeRepo.getDb();
        const legacyQname = node.language === 'markdown' && !headingSlugsUpgraded(db)
            ? legacyHeadingQname(node, ctx.graphEngine.nodeRepo.getNodesByFilePath(node.file_path)) : undefined;
        const annotationQnames = legacyQname
            ? [node.qualified_name, legacyQname]
            : [node.qualified_name];
        const qPlaceholders = annotationQnames.map(() => '?').join(', ');
        const annotations = db.prepare(
            `SELECT kind, body, author, created_at FROM annotations WHERE node_qname IN (${qPlaceholders}) ORDER BY created_at DESC LIMIT 5`
        ).all(...annotationQnames) as { kind: string; body: string; author: string; created_at: number }[];
        if (annotations.length > 0) {
            text += `\n#### Agent Annotations:\n`;
            for (const a of annotations) {
                const date = new Date(a.created_at * 1000).toISOString().slice(0, 10);
                text += `- **[${a.kind}]** ${a.body.slice(0, 200)} *(${a.author}, ${date})*\n`;
            }
            const { total } = db.prepare(`SELECT COUNT(*) AS total FROM annotations WHERE node_qname IN (${qPlaceholders})`).get(...annotationQnames) as { total: number };
            if (total > annotations.length) text += `- (+${total - annotations.length} more: get_annotations)\n`;
        }

        // P7: surface verified behavior — captured test specs and their assertions.
        const testSpecs = db.prepare(
            'SELECT title, assertions FROM test_specs WHERE target_qname = ?'
        ).all(node.qualified_name) as { title: string; assertions: string }[];
        if (testSpecs.length > 0) {
            text += `\n#### Verified Behavior:\n`;
            for (const spec of testSpecs.slice(0, 10)) {
                const assertions = JSON.parse(spec.assertions) as string[];
                text += `- **${spec.title}**`;
                if (assertions.length > 0) {
                    text += `: ${assertions.slice(0, 3).join('; ')}`;
                    if (assertions.length > 3) text += ` (+${assertions.length - 3} more)`;
                }
                text += '\n';
            }
            if (testSpecs.length > 10) text += `- (+${testSpecs.length - 10} more: get_related_tests)\n`;
        }

        text += `\n#### Metrics:\n- LOC: ${node.loc}, CC: ${node.cyclomatic}\n- Static Coupling: Fan-in: ${node.fan_in || 0}, Fan-out: ${node.fan_out || 0}\n`;

        if (args.include_source !== false) {
            if (!ctx.securityProvider) {
                text += '\n\n> [!WARNING] Source code unavailable: security provider not initialized.';
            } else {
                try {
                    ctx.securityProvider.validatePath(node.file_path);
                    const content = fs.readFileSync(node.file_path, 'utf8').split('\n');
                    // M-6: validate start_line/end_line before slicing
                    if (node.start_line < 1 || node.end_line < node.start_line) {
                        text += '\n> [!WARNING] Invalid line range in database record.';
                    } else {
                        const snippet = content.slice(node.start_line - 1, node.end_line);
                        const isCut = snippet.length > MAX_SOURCE_LINES;
                        const display = isCut
                            ? `${snippet.slice(0, FIRST_LINES).join('\n')}\n\n// ... [cut: lines ${node.start_line + FIRST_LINES}-${node.end_line} of the file are not shown] ...`
                            : snippet.join('\n');
                        if (isCut) text += membersOf(node, ctx.graphEngine.nodeRepo.getNodesByFilePath(node.file_path), content);
                        text += '\n#### Source Code Snippet:\n```\n' + display + '\n```\n';
                    }
                } catch (e: any) {
                    // L-1: distinguish ENOENT vs EACCES
                    const reason = e.code === 'ENOENT' ? 'File not found'
                        : e.code === 'EACCES' ? 'Permission denied'
                        : String(e);
                    text += `\n> [!WARNING] Source unavailable: ${reason}`;
                }
            }
        }
        return { content: [{ type: "text", text }] };
    }
};
