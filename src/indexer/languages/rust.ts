/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import Parser from 'tree-sitter';
import * as fs from 'fs';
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

/** The module paths a `use` names, each as segments: `use a::{b, c::D as E}` gives [a,b] and [a,c,D]. */
function usePaths(node: Parser.SyntaxNode, prefix: string[] = []): string[][] {
    switch (node.type) {
        case 'use_declaration': {
            const argument = node.childForFieldName('argument') ?? node.namedChildren.find(c => c.type !== 'visibility_modifier');
            return argument ? usePaths(argument, prefix) : [];
        }
        case 'scoped_use_list': {
            const base = [...prefix, ...(node.childForFieldName('path')?.text.split('::') ?? [])];
            const list = node.childForFieldName('list');
            return list ? usePaths(list, base) : [base];
        }
        case 'use_list':
            return node.namedChildren.flatMap(c => usePaths(c, prefix));
        case 'use_as_clause': {
            const original = node.childForFieldName('path');
            return original ? usePaths(original, prefix) : [];
        }
        case 'use_wildcard':
            return [[...prefix, ...(node.namedChildren[0]?.text.split('::') ?? [])]];
        case 'self': // `use a::{self, b}` names `a` itself
            return [prefix];
        default:
            return [[...prefix, ...node.text.split('::')]];
    }
}

/**
 * Where a file sits in its crate: the crate's `src` directory and the modules
 * leading to the file (`src/a/b.rs` and `src/a/b/mod.rs` are [a, b]). Only
 * files directly under `src` count; `src/bin`, tests and examples are crates
 * of their own.
 */
function crateLocation(absFilePath: string): { srcDir: string; modules: string[] } | undefined {
    let dir = path.dirname(absFilePath);
    for (let i = 0; i < 8; i++) {
        if (fs.existsSync(path.join(dir, 'Cargo.toml'))) break;
        const parent = path.dirname(dir);
        if (parent === dir) return undefined;
        dir = parent;
    }
    const srcDir = path.join(dir, 'src');
    const parts = path.relative(srcDir, absFilePath).split(path.sep);
    if (!fs.existsSync(srcDir) || parts[0] === '..' || parts[0] === 'bin' || path.isAbsolute(parts[0])) return undefined;
    const last = parts.pop()!.replace(/\.rs$/, '');
    if (parts.length > 0 || (last !== 'lib' && last !== 'main')) parts.push(...(last === 'mod' ? [] : [last]));
    return { srcDir, modules: parts };
}

/**
 * The file of the deepest module of `modules` that has a file of its own
 * (`a.rs` or `a/mod.rs` under the parent's directory). Whatever follows is an
 * item, or a module written inline in that file. Without modules the crate
 * root, if lib.rs and main.rs do not both exist.
 */
function moduleFile(srcDir: string, modules: string[]): string | undefined {
    const roots = ['lib.rs', 'main.rs'].map(r => path.join(srcDir, r)).filter(r => fs.existsSync(r));
    let found = roots.length === 1 ? roots[0] : undefined;
    const dirs: string[] = [];
    for (const m of modules) {
        const base = path.join(srcDir, ...dirs, m);
        const file = [`${base}.rs`, path.join(base, 'mod.rs')].find(c => fs.existsSync(c));
        if (!file) break;
        found = file;
        dirs.push(m);
    }
    return found;
}

/** The project file a `use` path depends on, or undefined for std, other crates and what cannot be told. */
function resolveUse(segments: string[], absFilePath: string): string | undefined {
    const here = crateLocation(absFilePath);
    if (!here || segments.length === 0) return undefined;
    let base: string[];
    let rest = segments;
    if (segments[0] === 'crate') { base = []; rest = segments.slice(1); }
    else if (segments[0] === 'self') { base = here.modules; rest = segments.slice(1); }
    else if (segments[0] === 'super') {
        base = here.modules;
        while (rest[0] === 'super') { base = base.slice(0, -1); rest = rest.slice(1); }
    } else {
        // 2018 paths: the first name is a child module of this one, or an external crate.
        const child = moduleFile(here.srcDir, [...here.modules, segments[0]]);
        if (!child || child === moduleFile(here.srcDir, here.modules)) return undefined;
        base = here.modules;
    }
    const file = moduleFile(here.srcDir, [...base, ...rest]);
    return file && path.resolve(file) !== path.resolve(absFilePath) ? file : undefined;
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

        if (absFilePath && node.type === 'use_declaration') {
            // A `use` of the project's own modules depends on the file that holds them.
            const files = new Set<string>();
            for (const segments of usePaths(node)) {
                const file = resolveUse(segments, absFilePath);
                if (file) files.add(toCanonical(file));
            }
            for (const file of files) edges.push({ from_qname: fromQName, to_qname: file, edge_type: 'depends_on', dynamic: false });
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
