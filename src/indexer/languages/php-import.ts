/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import Parser from 'tree-sitter';
import * as fs from 'fs';
import * as path from 'path';
import { fileStamp } from '../../utils/file-stamp';
import { ImportedName } from '../types';

/** composer.json's PSR-4 prefixes with their directories, by composer.json path and stamp. */
const composerCache = new Map<string, { stamp: string | undefined; dir: string; prefixes: Array<[string, string[]]> }>();

/** The PSR-4 map of the nearest composer.json above a file, longest prefix first. */
function psr4Map(absFilePath: string): { dir: string; prefixes: Array<[string, string[]]> } | undefined {
    let dir = path.dirname(absFilePath);
    for (let i = 0; i < 8; i++) {
        const file = path.join(dir, 'composer.json');
        try {
            const stamp = fileStamp(file);
            const cached = composerCache.get(file);
            if (cached && stamp !== undefined && cached.stamp === stamp) return cached;
            const json = JSON.parse(fs.readFileSync(file, 'utf8'));
            const prefixes: Array<[string, string[]]> = [];
            for (const section of [json.autoload, json['autoload-dev']]) {
                for (const [prefix, dirs] of Object.entries<unknown>(section?.['psr-4'] ?? {})) {
                    prefixes.push([prefix, (Array.isArray(dirs) ? dirs : [dirs]).filter((d): d is string => typeof d === 'string')]);
                }
            }
            prefixes.sort((a, b) => b[0].length - a[0].length);
            const entry = { stamp, dir, prefixes };
            composerCache.set(file, entry);
            return entry;
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return undefined; // a composer.json that cannot be read
        }
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    return undefined;
}

/** The class names a `use` declaration imports, fully qualified; `use function` and `use const` import no class. */
function usedClasses(declaration: Parser.SyntaxNode): string[] {
    const names: string[] = [];
    const prefix = declaration.namedChildren.find(c => c.type === 'namespace_name')?.text;
    const clauses = declaration.descendantsOfType('namespace_use_clause');
    for (const clause of clauses) {
        if (clause.children.some(c => c.type === 'function' || c.type === 'const')) continue;
        if (declaration.children.some(c => c.type === 'function' || c.type === 'const')) continue;
        const name = clause.namedChildren.find(c => c.type === 'qualified_name' || c.type === 'name')?.text;
        if (name) names.push((prefix ? `${prefix}\\${name}` : name).replace(/^\\/, ''));
    }
    return names;
}

/** What `use function P\help`, `use function P\{a, b as c}` and `use P\{function d}` import, by the lowercase name it is called by. */
export function usedPhpFunctions(root: Parser.SyntaxNode): Map<string, ImportedName> {
    const names = new Map<string, ImportedName>();
    const isFunction = (n: Parser.SyntaxNode) => n.children.some(c => c.type === 'function');
    for (const declaration of root.descendantsOfType('namespace_use_declaration')) {
        const prefix = declaration.namedChildren.find(c => c.type === 'namespace_name')?.text;
        for (const clause of declaration.descendantsOfType('namespace_use_clause')) {
            if (!isFunction(declaration) && !isFunction(clause)) continue;
            const written = clause.namedChildren.find(c => c.type === 'qualified_name' || c.type === 'name')?.text;
            const path = (prefix ? `${prefix}\\${written}` : written ?? '').split('\\').filter(Boolean);
            const name = path.pop();
            if (name) names.set((clause.childForFieldName('alias')?.text ?? name).toLowerCase(), { name, package: path });
        }
    }
    return names;
}

/** Whether composer.json tells where the classes of the project are. */
export const hasPhpClassMap = (absFilePath: string): boolean => (psr4Map(absFilePath)?.prefixes.length ?? 0) > 0;

/** The fully qualified class that a short name stands for by a `use` declaration of the file, alias included. */
export function usedPhpClass(name: string, root: Parser.SyntaxNode): string | undefined {
    for (const declaration of root.descendantsOfType('namespace_use_declaration')) {
        const classes = usedClasses(declaration);
        const clauses = declaration.descendantsOfType('namespace_use_clause');
        // usedClasses() leaves out functions and constants; a declaration of classes has one per clause.
        if (classes.length !== clauses.length) continue;
        for (const [i, clause] of clauses.entries()) {
            const alias = /\sas\s+(\w+)\s*$/i.exec(clause.text)?.[1] ?? classes[i].split('\\').pop()!;
            if (alias.toLowerCase() === name.toLowerCase()) return classes[i];
        }
    }
    return undefined;
}

/**
 * The file PSR-4 maps a class to, when it exists. With `expected`, otherwise the
 * file it would be in: a reference to it waits for a class that is not there yet.
 */
export function resolvePhpClassFile(className: string, absFilePath: string, expected = false): string | undefined {
    const map = psr4Map(absFilePath);
    if (!map) return undefined;
    const fqn = className.replace(/^\\/, '');
    let wanted: string | undefined;
    for (const [prefix, dirs] of map.prefixes) {
        if (!fqn.startsWith(prefix)) continue;
        const relative = `${fqn.slice(prefix.length).replace(/\\/g, '/')}.php`;
        for (const d of dirs) {
            const file = path.resolve(map.dir, d, relative);
            if (fs.existsSync(file)) return file;
            wanted ??= file;
        }
    }
    return expected ? wanted : undefined;
}

/** `__DIR__ . '/x.php'`, `dirname(__FILE__) . '/x.php'`: the path an include expression spells out, or undefined when it depends on anything else. */
function includedPath(expr: Parser.SyntaxNode, absFilePath: string): string | undefined {
    switch (expr.type) {
        case 'parenthesized_expression':
            return expr.namedChildren[0] && includedPath(expr.namedChildren[0], absFilePath);
        case 'string':
            return expr.namedChildren.length === 1 && expr.namedChildren[0].type === 'string_content' ? expr.namedChildren[0].text
                : expr.namedChildren.length === 0 ? '' : undefined;
        case 'name':
            return expr.text === '__DIR__' ? path.dirname(absFilePath) : expr.text === '__FILE__' ? absFilePath : undefined;
        case 'function_call_expression': {
            const args = expr.childForFieldName('arguments')?.namedChildren ?? [];
            const inner = args.length === 1 ? args[0].namedChildren[0] : undefined;
            const base = inner && includedPath(inner, absFilePath);
            return expr.childForFieldName('function')?.text === 'dirname' && base ? path.dirname(base) : undefined;
        }
        case 'binary_expression': {
            if (expr.children.find(c => !c.isNamed)?.type !== '.') return undefined;
            const left = includedPath(expr.namedChildren[0], absFilePath);
            const right = includedPath(expr.namedChildren[1], absFilePath);
            return left !== undefined && right !== undefined ? left + right : undefined;
        }
    }
    return undefined;
}

/** The project files an `use` declaration or a `require`/`include` expression names, when they can be told. */
export function resolvePhpImport(node: Parser.SyntaxNode, absFilePath: string): string[] {
    if (node.type === 'namespace_use_declaration') {
        return usedClasses(node).map(c => resolvePhpClassFile(c, absFilePath)).filter((f): f is string => !!f);
    }
    const target = node.namedChildren[0] && includedPath(node.namedChildren[0], absFilePath);
    // `require 'x.php'` is looked up in PHP's include path, which is not known here.
    if (!target || !path.isAbsolute(target)) return [];
    const file = path.resolve(target);
    try {
        return fs.statSync(file).isFile() && file !== path.resolve(absFilePath) ? [file] : [];
    } catch {
        return [];
    }
}
