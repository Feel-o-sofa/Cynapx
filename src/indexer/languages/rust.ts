/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import Parser from 'tree-sitter';
import * as path from 'path';
import { LanguageDescriptor } from './descriptor';
import { TestSpec } from '../types';
import { truncate } from './test-spec-helpers';
import { toCanonical } from '../../utils/paths';

/**
 * A `function_item` is a test if one of its immediately preceding
 * `attribute_item` siblings contains the `test` attribute (e.g. `#[test]`,
 * `#[tokio::test]`). Walk preceding siblings, stopping at the first non-attribute.
 */
function isRustTest(fn: Parser.SyntaxNode): boolean {
    let prev = fn.previousNamedSibling;
    while (prev && prev.type === 'attribute_item') {
        if (/\btest\b/.test(prev.text)) return true;
        prev = prev.previousNamedSibling;
    }
    return false;
}

/** Collect assert!/assert_eq!/assert_ne! macro invocations as strings. */
function collectRustAsserts(fn: Parser.SyntaxNode): string[] {
    const out: string[] = [];
    for (const mac of fn.descendantsOfType('macro_invocation')) {
        const macroName = mac.childForFieldName('macro')?.text ?? '';
        if (macroName.startsWith('assert')) {
            out.push(truncate(mac.text));
        }
    }
    return out;
}

/**
 * The type an `impl` block is for, without generics, references or its path:
 * `impl<T> Repo<T>` and `impl Trait for &a::Repo` both name `Repo`.
 */
function implTypeName(impl: Parser.SyntaxNode): string | undefined {
    let type = impl.childForFieldName('type');
    while (type?.type === 'reference_type') type = type.childForFieldName('type');
    if (type?.type === 'generic_type') type = type.childForFieldName('type');
    if (type?.type === 'scoped_type_identifier') type = type.childForFieldName('name');
    return type?.text;
}

export const rustDescriptor: LanguageDescriptor = {
    name: 'rust',
    extensions: ['rs'],
    grammarModule: 'tree-sitter-rust',
    queryFile: 'rust.scm',
    captureMap: [
        ['class', 'class'],
        ['function', 'function'],
        ['interface', 'interface'],
        ['module', 'module']
    ],
    defaultSymbolType: 'field',
    decisionPoints: ['if_expression', 'for_expression', 'while_expression', 'loop_expression', 'match_arm', 'binary_expression'],
    normalizeDocstring(raw: string): string {
        return raw.replace(/^\s*\/\/[\/!]\s?/gm, '').trim();
    },
    resolveImport(node, fromQName, edges, captureName, absFilePath) {
        if (captureName === 'relation.implements') {
            // `impl Repo for FileRepo`: FileRepo implements Repo. An impl block is not a
            // symbol, so the edge starts at the type, qualified like its definition.
            const trait = node.text.replace(/<.*$/s, '').split('::').pop();
            const type = node.parent && implTypeName(node.parent);
            if (trait && type && absFilePath) {
                const modules: string[] = [];
                for (let p = node.parent!.parent; p; p = p.parent) {
                    if (p.type === 'mod_item' && p.childForFieldName('body')) modules.unshift(p.childForFieldName('name')?.text ?? '');
                }
                fromQName = toCanonical(`${absFilePath}#${[...modules, type].join('.')}`);
            }
            if (trait) edges.push({ from_qname: fromQName, to_qname: trait, edge_type: 'implements', dynamic: false });
            return;
        }
        if (node.type === 'mod_item') {
            // External module declaration `mod foo;` (no inline `{ ... }` body)
            // resolves to a sibling source file: `<dir>/foo.rs` or `<dir>/foo/mod.rs`.
            // Inline `mod foo { ... }` modules already become module nodes in the
            // definition pass, so skip those here.
            if (node.childForFieldName('body')) return;
            const name = node.childForFieldName('name')?.text;
            if (!name || !absFilePath) return;
            const dir = path.dirname(absFilePath);
            const candidates = [path.join(dir, `${name}.rs`), path.join(dir, name, 'mod.rs')];
            for (const candidate of candidates) {
                edges.push({
                    from_qname: fromQName,
                    to_qname: toCanonical(candidate),
                    edge_type: 'depends_on',
                    dynamic: false
                });
            }
            return;
        }

        const pathNode = node.descendantsOfType('identifier').pop();
        if (pathNode) {
            edges.push({
                from_qname: fromQName,
                to_qname: `crate:${pathNode.text}`,
                edge_type: 'depends_on',
                dynamic: false
            });
        }
    },
    ownerTypeName(defNode) {
        const impl = defNode.parent?.parent;
        return impl?.type === 'impl_item' && defNode.parent?.type === 'declaration_list' ? implTypeName(impl) : undefined;
    },
    visibilityOf(defNode, _name, modifiers) {
        if (modifiers.some(m => m.startsWith('pub'))) return 'public';
        // Items in a trait or a trait impl (`impl Display for X`) are as visible
        // as the trait and are called through it, never by their own name.
        for (let p = defNode.parent; p; p = p.parent) {
            if (p.type === 'trait_item' || (p.type === 'impl_item' && p.childForFieldName('trait'))) return 'public';
            if (p.type === 'impl_item' || p.type === 'mod_item') break;
        }
        return 'private';
    },
    extractTestSpecs(root, filePath, fileQname): TestSpec[] {
        const specs: TestSpec[] = [];
        // Tests may live at the top level or inside `#[cfg(test)] mod tests { ... }`,
        // so scan all function_item nodes and filter by the #[test] attribute.
        for (const fn of root.descendantsOfType('function_item')) {
            if (!isRustTest(fn)) continue;
            const name = fn.childForFieldName('name')?.text;
            if (!name) continue;
            specs.push({
                testQname: `${fileQname}#${name}`,
                title: name,
                // #[cfg(test)] tests live beside the code they exercise, so the
                // file itself is the target (matches the file-level fallback in
                // get_related_tests).
                targetQname: fileQname,
                assertions: collectRustAsserts(fn),
                filePath,
                startLine: fn.startPosition.row + 1
            });
        }
        return specs;
    }
};
