/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import Parser from 'tree-sitter';
import { LanguageDescriptor } from './descriptor';
import { TestSpec } from '../types';
import { inferProdFilePath, truncate } from './test-spec-helpers';
import { resolveJvmImport } from './jvm-import';
import { toCanonical } from '../../utils/paths';

/** True if a method_declaration carries a `@Test` annotation. */
function hasTestAnnotation(method: Parser.SyntaxNode): boolean {
    const modifiers = method.namedChildren.find(c => c.type === 'modifiers');
    if (!modifiers) return false;
    for (const mod of modifiers.namedChildren) {
        if (mod.type === 'marker_annotation' || mod.type === 'annotation') {
            const annName = mod.childForFieldName('name')?.text;
            if (annName === 'Test') return true;
        }
    }
    return false;
}

/** Collect assert*(...) / assertThat(...) invocations within a method body. */
function collectJavaAsserts(method: Parser.SyntaxNode): string[] {
    const out: string[] = [];
    for (const call of method.descendantsOfType('method_invocation')) {
        const name = call.childForFieldName('name')?.text ?? '';
        if (name.startsWith('assert')) {
            out.push(truncate(call.text));
        }
    }
    return out;
}

export const javaDescriptor: LanguageDescriptor = {
    name: 'java',
    extensions: ['java'],
    grammarModule: 'tree-sitter-java',
    queryFile: 'java.scm',
    captureMap: [
        ['class', 'class'],
        ['interface', 'interface']
    ],
    defaultSymbolType: 'function',
    implicitMemberCalls: true,
    createdType(expression, written) {
        const name = written?.text.replace(/<.*$/s, '').replace(/\s+/g, '');
        if (!name) return undefined;
        const imports = expression.tree.rootNode.namedChildren.filter(n => n.type === 'import_declaration' && !n.children.some(c => c.type === 'static'))
            .map(n => ({ path: n.namedChildren.find(c => c.type !== 'asterisk')?.text ?? '', all: n.namedChildren.some(c => c.type === 'asterisk') }));
        // `import java.util.Date`: `new Date()` is that one, whatever class of the project has the name.
        const head = name.split('.')[0];
        const imported = imports.find(i => !i.all && i.path.endsWith(`.${head}`));
        if (imported) return imported.path + name.slice(head.length);
        const own = expression.tree.rootNode.namedChildren.find(n => n.type === 'package_declaration')?.namedChildren.find(n => /identifier$/.test(n.type))?.text;
        return { type: name, packages: [...(own ? [own] : []), ...imports.filter(i => i.all).map(i => i.path)] };
    },
    decisionPoints: ['if_statement', 'for_statement', 'enhanced_for_statement', 'while_statement', 'do_statement', 'switch_label', 'catch_clause', 'ternary_expression', 'binary_expression'],
    resolveImport(node, fromQName, edges, captureName, absFilePath) {
        const text = node.text;
        if (captureName === 'relation.inherits') {
            edges.push({ from_qname: fromQName, to_qname: text, edge_type: 'inherits', dynamic: false });
        } else if (captureName === 'relation.implements') {
            edges.push({ from_qname: fromQName, to_qname: text, edge_type: 'implements', dynamic: false });
        } else if (captureName?.includes('import')) {
            edges.push({ from_qname: fromQName, to_qname: text, edge_type: 'depends_on', dynamic: false });
            const file = absFilePath && resolveJvmImport(text, node.tree.rootNode.text, absFilePath);
            // One edge per file, however many of its types are imported.
            if (file && !edges.some(e => e.edge_type === 'depends_on' && e.from_qname === fromQName && e.to_qname === toCanonical(file))) {
                edges.push({ from_qname: fromQName, to_qname: toCanonical(file), edge_type: 'depends_on', dynamic: false });
            }
        }
    },
    extractTestSpecs(root, filePath, fileQname): TestSpec[] {
        const specs: TestSpec[] = [];
        // `FooTest.java` exercises `Foo.java` (src/test → src/main mapped).
        const targetQname = inferProdFilePath(filePath);
        for (const method of root.descendantsOfType('method_declaration')) {
            if (!hasTestAnnotation(method)) continue;
            const name = method.childForFieldName('name')?.text;
            if (!name) continue;
            specs.push({
                testQname: `${fileQname}#${name}`,
                title: name,
                targetQname,
                assertions: collectJavaAsserts(method),
                filePath,
                startLine: method.startPosition.row + 1
            });
        }
        return specs;
    }
};
