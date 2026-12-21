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
import { directChildrenOfType, inferProdFilePath, truncate } from './test-spec-helpers';
import { toCanonical } from '../../utils/paths';

/** What was read from a go.mod, or a package directory's non-test .go files, while its modification time stays the same. */
const goModCache = new Map<string, { mtimeMs: number; modulePath: string | undefined }>();
const goPackageFilesCache = new Map<string, { mtimeMs: number; files: string[] }>();

function mtimeOf(target: string): number | undefined {
    try { return fs.statSync(target).mtimeMs; } catch { return undefined; }
}

/** Walk up from `dir` to find the nearest go.mod and read its module path. */
function findGoModule(dir: string): { modulePath: string; moduleDir: string } | null {
    for (;;) {
        const file = path.join(dir, 'go.mod');
        const mtimeMs = mtimeOf(file);
        if (mtimeMs !== undefined) {
            let entry = goModCache.get(file);
            if (entry?.mtimeMs !== mtimeMs) {
                let modulePath: string | undefined;
                try {
                    modulePath = fs.readFileSync(file, 'utf8').match(/^\s*module\s+(\S+)/m)?.[1];
                } catch { /* unreadable: no module */ }
                goModCache.set(file, entry = { mtimeMs, modulePath });
            }
            return entry!.modulePath ? { modulePath: entry!.modulePath, moduleDir: dir } : null;
        }
        const parent = path.dirname(dir);
        if (parent === dir) return null;
        dir = parent;
    }
}

/** Non-test .go files directly inside a package directory. */
function listGoPackageFiles(pkgDir: string): string[] {
    const mtimeMs = mtimeOf(pkgDir);
    if (mtimeMs === undefined) return [];
    const cached = goPackageFilesCache.get(pkgDir);
    if (cached?.mtimeMs === mtimeMs) return cached.files;
    let files: string[] = [];
    try {
        files = fs.readdirSync(pkgDir)
            .filter(f => f.endsWith('.go') && !f.endsWith('_test.go'))
            .map(f => path.join(pkgDir, f));
    } catch { /* not a directory, or unreadable */ }
    goPackageFilesCache.set(pkgDir, { mtimeMs, files });
    return files;
}

/** Test hook: clear the go.mod / package-listing caches (fixtures reuse temp dirs). */
export function clearGoModuleCaches(): void {
    goModCache.clear();
    goPackageFilesCache.clear();
}

/** True if the function has a `*testing.T` (or `*testing.B`) parameter. */
function hasTestingParam(fn: Parser.SyntaxNode): boolean {
    const params = fn.childForFieldName('parameters');
    if (!params) return false;
    return params.text.includes('testing.T') || params.text.includes('testing.B');
}

/**
 * Collect assertion-like statements from a Go test function body:
 *  - t.Error* / t.Fatal* calls
 *  - testify assert.* / require.* calls
 *  - `if <comparison>` guard conditions
 * Does not descend into nested t.Run func literals (those become sub-specs).
 */
function collectGoAssertions(fn: Parser.SyntaxNode, body: Parser.SyntaxNode): string[] {
    const out: string[] = [];
    for (const call of body.descendantsOfType('call_expression')) {
        const callee = call.childForFieldName('function');
        if (!callee || callee.type !== 'selector_expression') continue;
        const text = callee.text.replace(/\s+/g, '');
        if (/^[A-Za-z_][\w]*\.(Error|Fatal)/.test(text) ||
            /^(assert|require)\./.test(text)) {
            out.push(truncate(call.text));
        }
    }
    for (const ifStmt of body.descendantsOfType('if_statement')) {
        const cond = ifStmt.childForFieldName('condition');
        if (cond && cond.type === 'binary_expression') {
            const op = cond.childForFieldName('operator')?.text ?? '';
            if (['==', '!=', '<', '>', '<=', '>='].includes(op)) {
                out.push(truncate(`if ${cond.text}`));
            }
        }
    }
    return out;
}

/** Extract t.Run("name", ...) subtest string literals within a test body. */
function collectGoSubtests(body: Parser.SyntaxNode): string[] {
    const out: string[] = [];
    for (const call of body.descendantsOfType('call_expression')) {
        const callee = call.childForFieldName('function');
        if (!callee || callee.type !== 'selector_expression') continue;
        if (callee.childForFieldName('field')?.text !== 'Run') continue;
        const args = call.childForFieldName('arguments');
        const firstArg = args?.namedChildren[0];
        if (firstArg && firstArg.type === 'interpreted_string_literal') {
            out.push(firstArg.text.replace(/^"|"$/g, ''));
        }
    }
    return out;
}

export const goDescriptor: LanguageDescriptor = {
    name: 'go',
    extensions: ['go'],
    grammarModule: 'tree-sitter-go',
    queryFile: 'go.scm',
    captureMap: [
        ['class', 'class'],
        ['interface', 'interface'],
        ['function', 'function'],
        ['method', 'method']
    ],
    defaultSymbolType: 'field',
    decisionPoints: ['if_statement', 'for_statement', 'expression_case', 'type_case', 'communication_case', 'binary_expression'],
    normalizeDocstring(raw: string): string {
        return raw.replace(/^\s*\/\/\s?/gm, '').trim();
    },
    ownerTypeName(defNode) {
        // `func (c *Client) Run()`: the receiver's type names the owner.
        if (defNode.type !== 'method_declaration') return undefined;
        return defNode.childForFieldName('receiver')?.descendantsOfType('type_identifier')[0]?.text;
    },
    visibilityOf(_defNode, name) {
        // Go exports by capitalization; an unexported name is private to its package.
        return /^[A-Z]/.test(name) ? 'public' : 'private';
    },
    receiverName(defNode) {
        if (defNode.type !== 'method_declaration') return undefined;
        return defNode.childForFieldName('receiver')?.descendantsOfType('parameter_declaration')[0]?.childForFieldName('name')?.text;
    },
    resolveImport(node, fromQName, edges, captureName, absFilePath) {
        if (captureName === 'relation.embeds') {
            // An embedded field promotes its type's methods, like a base class.
            const embedded = node.text.replace(/^\*/, '').split('.').pop();
            if (embedded) edges.push({ from_qname: fromQName, to_qname: embedded, edge_type: 'inherits', dynamic: false });
            return;
        }
        const pathNode = node.descendantsOfType('interpreted_string_literal')[0];
        if (!pathNode) return;
        const pkgPath = pathNode.text.replace(/"/g, '');

        // Local module import: when the import path lives under the nearest
        // go.mod's module path, resolve it to the package's .go files so the
        // graph gets real file-to-file edges. Candidates that are not indexed
        // are dropped harmlessly by the update pipeline (same contract as the
        // Python/Rust local-import resolution, P8-3).
        if (absFilePath) {
            const mod = findGoModule(path.dirname(absFilePath));
            if (mod && (pkgPath === mod.modulePath || pkgPath.startsWith(mod.modulePath + '/'))) {
                const rel = pkgPath === mod.modulePath ? '' : pkgPath.slice(mod.modulePath.length + 1);
                const pkgDir = path.join(mod.moduleDir, rel);
                const files = listGoPackageFiles(pkgDir);
                for (const file of files) {
                    edges.push({
                        from_qname: fromQName,
                        to_qname: toCanonical(file),
                        edge_type: 'depends_on',
                        dynamic: false
                    });
                }
                if (files.length > 0) return;
            }
        }

        // External (or unresolvable local) package import.
        edges.push({
            from_qname: fromQName,
            to_qname: `package:${pkgPath}`,
            edge_type: 'depends_on',
            dynamic: false
        });
    },
    extractTestSpecs(root, filePath, fileQname): TestSpec[] {
        const specs: TestSpec[] = [];
        // `foo_test.go` exercises the sibling `foo.go`; `TestAdd` targets its
        // `Add` symbol (canonical qnames are lowercase). Best-effort: a target
        // that resolves to nothing simply never matches a lookup.
        const prodFile = inferProdFilePath(filePath);
        for (const fn of directChildrenOfType(root, 'function_declaration')) {
            const name = fn.childForFieldName('name')?.text;
            if (!name || !name.startsWith('Test') || !hasTestingParam(fn)) continue;
            const body = fn.childForFieldName('body');
            if (!body) continue;

            const symbol = name.length > 'Test'.length ? name.slice('Test'.length).toLowerCase() : undefined;
            const targetQname = prodFile ? (symbol ? `${prodFile}#${symbol}` : prodFile) : undefined;

            specs.push({
                testQname: `${fileQname}#${name}`,
                title: name,
                targetQname,
                assertions: collectGoAssertions(fn, body),
                filePath,
                startLine: fn.startPosition.row + 1
            });

            for (const sub of collectGoSubtests(body)) {
                specs.push({
                    testQname: `${fileQname}#${name}/${sub}`,
                    title: `${name}/${sub}`,
                    targetQname,
                    assertions: [],
                    filePath,
                    startLine: fn.startPosition.row + 1
                });
            }
        }
        return specs;
    }
};
