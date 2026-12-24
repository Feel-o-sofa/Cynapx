/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import Parser from 'tree-sitter';
import { LanguageDescriptor } from './descriptor';
import { ImportedName, TestSpec } from '../types';
import { inferProdFilePath, truncate } from './test-spec-helpers';
import { resolveJvmImport } from './jvm-import';
import { toCanonical } from '../../utils/paths';

/** True if a function_declaration carries a `@Test` annotation (JUnit / kotlin.test). */
function hasTestAnnotation(fn: Parser.SyntaxNode): boolean {
    const modifiers = fn.namedChildren.find(c => c.type === 'modifiers');
    if (!modifiers) return false;
    for (const ann of modifiers.descendantsOfType('annotation')) {
        // Matches @Test and qualified forms like @org.junit.jupiter.api.Test.
        if (/(^|\.)Test$/.test(ann.text.replace(/^@/, '').trim())) return true;
    }
    return false;
}

/** Collect assert*(...) calls (kotlin.test / JUnit / AssertJ-style) within a test body. */
function collectKotlinAsserts(fn: Parser.SyntaxNode): string[] {
    const out: string[] = [];
    for (const call of fn.descendantsOfType('call_expression')) {
        const callee = call.namedChildren[0];
        if (!callee) continue;
        const text = callee.text.replace(/\s+/g, '');
        if (/^assert/.test(text) || /(^|\.)assert\w*$/i.test(text)) {
            out.push(truncate(call.text));
        }
    }
    return out;
}

/**
 * `class CodeBlock⏎private constructor(...)`, the layout ktfmt produces: the
 * grammar cannot read a primary constructor that starts on its own line, and
 * the whole class is lost to a parse error. The line break is moved into the
 * constructor's parameter list (to its first space), where breaks are
 * allowed. Offsets and the line count are unchanged, and so is every line
 * after the header.
 */
export function joinConstructorLine(source: string): string {
    const header = /(\bclass\s+\w+(?:\s*<[^>{}()]*>)?)([ \t]*\r?\n[ \t]*)((?:(?:private|internal|protected|public|@\w+(?:\([^()]*\))?)\s+)*constructor\s*\()/g;
    const out = source.split('');
    for (const m of source.matchAll(header)) {
        const gapStart = m.index! + m[1].length;
        const paramsStart = gapStart + m[2].length + m[3].length;
        // The first space inside the parameter list takes the line break.
        let space = -1;
        for (let i = paramsStart, depth = 1; i < source.length && depth > 0; i++) {
            const ch = source[i];
            if (ch === '(') depth++;
            else if (ch === ')') depth--;
            else if ((ch === ' ' || ch === '\t') && depth === 1) { space = i; break; }
        }
        if (space < 0) continue;
        const breaks = (m[2].match(/\n/g) ?? []).length;
        if (breaks !== 1) continue;
        for (let i = gapStart; i < gapStart + m[2].length; i++) if (out[i] === '\n' || out[i] === '\r') out[i] = ' ';
        out[space] = '\n';
    }
    // Newer syntax the grammar predates, rewritten to the same length:
    // `0..<n` (until) as `0.. n`, and binary literals `0b1011` as `001011`.
    return out.join('').replace(/\.\.</g, '.. ').replace(/\b0[bB](?=[01_]+\b)/g, '00');
}

export const kotlinDescriptor: LanguageDescriptor = {
    name: 'kotlin',
    extensions: ['kt', 'kts'],
    grammarModule: 'tree-sitter-kotlin',
    queryFile: 'kotlin.scm',
    captureMap: [
        ['class', 'class']
    ],
    defaultSymbolType: 'function',
    implicitMemberCalls: true,
    importedNames(root) {
        const names = new Map<string, ImportedName>();
        for (const header of root.descendantsOfType('import_header')) {
            const path = header.namedChildren.find(c => c.type === 'identifier')?.text.replace(/[\s`]/g, '').split('.') ?? [];
            const name = path.pop();
            // `p.*` names nothing, and `p.Colors.red` a member of an object.
            if (!name || path.length === 0 || /^[A-Z]/.test(path[path.length - 1]) || header.namedChildren.some(c => c.type === 'wildcard_import')) continue;
            const alias = header.namedChildren.find(c => c.type === 'import_alias')?.namedChildren[0]?.text;
            names.set(alias ?? name, { name, package: path });
        }
        return names;
    },
    preprocessSource: joinConstructorLine,
    decisionPoints: ['if_expression', 'for_statement', 'while_statement', 'catch_block'],
    normalizeDocstring(raw: string): string {
        // KDoc block (/** ... */) or plain line comments (// ...).
        return raw
            .replace(/^\/\*\*?/, '')
            .replace(/\*\/\s*$/, '')
            .replace(/^\s*\*\s?/gm, '')
            .replace(/^\s*\/\/\s?/gm, '')
            .trim();
    },
    resolveImport(node, fromQName, edges, captureName, absFilePath) {
        const text = node.text;

        if (captureName === 'relation.inherits') {
            edges.push({
                from_qname: fromQName,
                to_qname: `class:${text.split('(')[0].trim()}`,
                edge_type: 'inherits',
                dynamic: false
            });
        } else if (captureName === 'import.name') {
            edges.push({
                from_qname: fromQName,
                to_qname: `package:${text}`,
                edge_type: 'depends_on',
                dynamic: false
            });
            const file = absFilePath && resolveJvmImport(text, node.tree.rootNode.text, absFilePath);
            // One edge per file, however many of its types are imported.
            if (file && !edges.some(e => e.edge_type === 'depends_on' && e.from_qname === fromQName && e.to_qname === toCanonical(file))) {
                edges.push({ from_qname: fromQName, to_qname: toCanonical(file), edge_type: 'depends_on', dynamic: false });
            }
        }
    },
    extractTestSpecs(root, filePath, fileQname): TestSpec[] {
        const specs: TestSpec[] = [];
        // `FooTest.kt` exercises `Foo.kt` (src/test → src/main mapped).
        const targetQname = inferProdFilePath(filePath);
        for (const fn of root.descendantsOfType('function_declaration')) {
            if (!hasTestAnnotation(fn)) continue;
            const name = fn.namedChildren.find(c => c.type === 'simple_identifier')?.text;
            if (!name) continue;
            specs.push({
                testQname: `${fileQname}#${name}`,
                title: name,
                targetQname,
                assertions: collectKotlinAsserts(fn),
                filePath,
                startLine: fn.startPosition.row + 1
            });
        }
        return specs;
    }
};
