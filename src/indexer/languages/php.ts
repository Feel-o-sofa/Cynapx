/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import Parser from 'tree-sitter';
import { LanguageDescriptor } from './descriptor';
import { TestSpec } from '../types';
import { inferProdFilePath, truncate } from './test-spec-helpers';
import { hasPhpClassMap, resolvePhpImport, resolvePhpClassFile, usedPhpClass, usedPhpFunctions } from './php-import';
import { toCanonical } from '../../utils/paths';

/** True if the enclosing class looks like a PHPUnit test class (`FooTest` / extends TestCase). */
function isTestClass(cls: Parser.SyntaxNode): boolean {
    const name = cls.childForFieldName('name')?.text ?? '';
    if (/Test$/.test(name)) return true;
    const base = cls.namedChildren.find(c => c.type === 'base_clause');
    return base ? /TestCase/.test(base.text) : false;
}

/** True if a method_declaration is a PHPUnit test: `test*` name or `#[Test]` attribute. */
function isTestMethod(method: Parser.SyntaxNode): boolean {
    const name = method.childForFieldName('name')?.text ?? '';
    if (name.startsWith('test')) return true;
    for (const attr of method.descendantsOfType('attribute')) {
        if (/(^|\\)Test$/.test(attr.text.replace(/^#\[|\]$/g, '').trim())) return true;
    }
    return false;
}

/** Collect $this->assert* / self::assert* / assert*() calls within a method body. */
function collectPhpAsserts(method: Parser.SyntaxNode): string[] {
    const out: string[] = [];
    for (const callType of ['member_call_expression', 'scoped_call_expression', 'function_call_expression']) {
        for (const call of method.descendantsOfType(callType)) {
            const name = call.childForFieldName('name')?.text ?? '';
            if (name.startsWith('assert') || name.startsWith('expect')) {
                out.push(truncate(call.text));
            }
        }
    }
    return out;
}

/** The class a qualified name (`\App\Client`, `Sub\Client`) stands for, through composer's PSR-4 map. */
function phpQualifiedClass(node: Parser.SyntaxNode, absFilePath: string, raw = node.text): string | undefined {
    let fqn = raw.slice(1);
    if (!raw.startsWith('\\')) {
        const ns = node.tree.rootNode.descendantsOfType('namespace_definition')[0]?.childForFieldName('name')?.text;
        fqn = ns ? `${ns}\\${raw}` : raw;
    }
    const file = resolvePhpClassFile(fqn, absFilePath, true);
    return file && toCanonical(`${file}#${fqn.split('\\').pop()!}`);
}

export const phpDescriptor: LanguageDescriptor = {
    name: 'php',
    extensions: ['php'],
    grammarModule: 'tree-sitter-php',
    grammarExport: 'php',
    queryFile: 'php.scm',
    captureMap: [
        ['class', 'class'],
        ['interface', 'interface'],
        ['method', 'method']
    ],
    defaultSymbolType: 'function',
    importedNames: usedPhpFunctions,
    decisionPoints: ['if_statement', 'for_statement', 'foreach_statement', 'while_statement', 'catch_clause'],
    normalizeDocstring(raw: string): string {
        // PHPDoc block (/** ... */), plain block, // or # line comments.
        return raw
            .replace(/^\/\*\*?/, '')
            .replace(/\*\/\s*$/, '')
            .replace(/^\s*\*\s?/gm, '')
            .replace(/^\s*(?:\/\/|#)\s?/gm, '')
            .trim();
    },
    resolveImport(node, fromQName, edges, captureName, absFilePath) {
        if (captureName?.startsWith('import')) {
            // A class imported by `use` (through composer's PSR-4 map) or a file that `require` spells out.
            if (!absFilePath) return;
            for (const file of new Set(resolvePhpImport(node, absFilePath).map(toCanonical))) {
                if (!edges.some(e => e.edge_type === 'depends_on' && e.from_qname === fromQName && e.to_qname === file)) {
                    edges.push({ from_qname: fromQName, to_qname: file, edge_type: 'depends_on', dynamic: false });
                }
            }
            return;
        }
        if (captureName?.startsWith('relation')) {
            let target = node.text;
            if (node.type === 'qualified_name') {
                if (!absFilePath) return;
                const known = phpQualifiedClass(node, absFilePath);
                if (!known) return; // vendor or unknown class: emit no relation so resolveBase cannot match a same-named local class
                target = known;
            }
            edges.push({
                from_qname: fromQName,
                to_qname: target,
                edge_type: captureName.endsWith('inherits') ? 'inherits' : 'implements',
                dynamic: false
            });
        }
    },
    createdType(_expression, written, absFilePath) {
        if (!written) return undefined;
        const used = written.type === 'name' ? usedPhpClass(written.text, written.tree.rootNode) : undefined;
        if (!used && written.type === 'name') return written.text;
        const full = used ? `\\${used}` : written.text;
        // Without a class map a namespace is matched with the folder; with one, what it does not find is not of the project.
        return phpQualifiedClass(written, absFilePath, full) ?? (hasPhpClassMap(absFilePath) ? undefined : full.replace(/^\\/, ''));
    },
    extractTestSpecs(root, filePath, fileQname): TestSpec[] {
        const specs: TestSpec[] = [];
        // `FooTest.php` exercises `Foo.php`.
        const targetQname = inferProdFilePath(filePath);
        for (const cls of root.descendantsOfType('class_declaration')) {
            if (!isTestClass(cls)) continue;
            for (const method of cls.descendantsOfType('method_declaration')) {
                if (!isTestMethod(method)) continue;
                const name = method.childForFieldName('name')?.text;
                if (!name) continue;
                specs.push({
                    testQname: `${fileQname}#${name}`,
                    title: name,
                    targetQname,
                    assertions: collectPhpAsserts(method),
                    filePath,
                    startLine: method.startPosition.row + 1
                });
            }
        }
        return specs;
    }
};
