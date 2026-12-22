/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import Parser from 'tree-sitter';
import * as fs from 'fs';
import * as path from 'path';
import { LanguageDescriptor } from './descriptor';
import { RawCodeEdge, TestSpec } from '../types';
import { directChildrenOfType, inferProdFilePath, truncate } from './test-spec-helpers';
import { toCanonical } from '../../utils/paths';

/** Returns the test function's name if it looks like a pytest/unittest test. */
function pyFuncName(fn: Parser.SyntaxNode): string | undefined {
    const nameNode = fn.childForFieldName('name');
    return nameNode?.text;
}

/** True for a class that holds unittest-style tests (Test*, *Test, *TestCase). */
function isUnittestClass(name: string): boolean {
    return name.startsWith('Test') || name.endsWith('Test') || name.endsWith('TestCase');
}

/** Collect `assert <expr>` statements within a function body as strings. */
function collectPyAsserts(fn: Parser.SyntaxNode): string[] {
    const out: string[] = [];
    for (const stmt of fn.descendantsOfType('assert_statement')) {
        out.push(truncate(stmt.text));
    }
    // unittest: self.assert*(...) calls
    for (const call of fn.descendantsOfType('call')) {
        const fnField = call.childForFieldName('function');
        if (fnField && fnField.text.replace(/\s+/g, '').startsWith('self.assert')) {
            out.push(truncate(call.text));
        }
    }
    return out;
}

/**
 * Resolve a Python relative import (`from . import x`, `from .utils import y`,
 * `from ..pkg import z`) to the canonical path(s) of the local target file(s)
 * and emit best-effort `depends_on` edges. Unresolved edges (targets outside
 * the project) drop harmlessly downstream, so emitting `.py` and package
 * `__init__.py` candidates is safe.
 *
 * Dot semantics: N leading dots = N directory levels. 1 dot = the importing
 * file's directory, 2 dots = its parent, so the base dir is the file dir gone
 * up (N - 1) levels.
 */
function resolvePyRelativeImport(
    stmt: Parser.SyntaxNode,
    relativeImport: Parser.SyntaxNode,
    fromQName: string,
    edges: RawCodeEdge[],
    absFilePath?: string
): void {
    if (!absFilePath) return;

    const prefixNode = relativeImport.descendantsOfType('import_prefix')[0];
    const dotCount = prefixNode ? (prefixNode.text.match(/\./g)?.length ?? 0) : 0;
    if (dotCount === 0) return;

    // Base directory: file's dir, then up (dotCount - 1) levels.
    let baseDir = path.dirname(absFilePath);
    for (let i = 0; i < dotCount - 1; i++) {
        baseDir = path.dirname(baseDir);
    }

    const emitModule = (segments: string[]): void => {
        if (segments.length === 0) return;
        const targetBase = path.join(baseDir, ...segments);
        const candidates = [`${targetBase}.py`, path.join(targetBase, '__init__.py')];
        for (const candidate of candidates) {
            edges.push({ from_qname: fromQName, to_qname: toCanonical(candidate), edge_type: 'depends_on', dynamic: false });
        }
    };

    const moduleDottedName = relativeImport.descendantsOfType('dotted_name')[0];
    if (moduleDottedName) {
        // `from .utils import x` / `from ..pkg.sub import y`
        emitModule(moduleDottedName.text.split('.'));
    } else {
        // `from . import z, w` — each imported name is a sibling module.
        for (let i = 0; i < stmt.childCount; i++) {
            const child = stmt.child(i)!;
            if (child.type === 'dotted_name' && stmt.fieldNameForChild(i) === 'name') {
                emitModule(child.text.split('.'));
            }
        }
    }
}

/**
 * Directories an absolute import may be relative to: the parent of the
 * topmost package containing the file (walking up through `__init__.py`),
 * and the file's own directory (a script importing a sibling module).
 */
function pySourceRoots(absFilePath: string): string[] {
    const fileDir = path.dirname(absFilePath);
    let top = fileDir;
    while (fs.existsSync(path.join(top, '__init__.py')) && path.dirname(top) !== top) {
        top = path.dirname(top);
    }
    return top === fileDir ? [fileDir] : [top, fileDir];
}

/** Directories that hold installed or generated code, never the project's own modules. */
const SKIPPED_DIRS = new Set(['node_modules', 'venv', 'env', '__pycache__', 'site-packages', 'dist', 'build', 'target']);
const MAX_PROJECT_PY_FILES = 20000;
/** One walk per project and batch: `version` is new for every batch, so a file created since the last one is seen. */
const projectFileCache = new Map<string, { version: number | undefined; files: Map<string, string[]> }>();

/** The project's `.py` files by module name (`llm` for `llm.py` and for `llm/__init__.py`), found under the nearest ancestor with a `.git`. */
function projectModules(absFilePath: string, version: number | undefined): { root: string; files: Map<string, string[]> } | undefined {
    let root = path.dirname(absFilePath);
    while (!fs.existsSync(path.join(root, '.git'))) {
        const up = path.dirname(root);
        if (up === root) return undefined;
        root = up;
    }
    const cached = projectFileCache.get(root);
    if (cached && version !== undefined && cached.version === version) return { root, files: cached.files };
    const files = new Map<string, string[]>();
    let count = 0;
    const walk = (dir: string): void => {
        let entries: fs.Dirent[];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const entry of entries) {
            if (count >= MAX_PROJECT_PY_FILES) return;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (!entry.name.startsWith('.') && !SKIPPED_DIRS.has(entry.name)) walk(full);
            } else if (entry.isFile() && entry.name.endsWith('.py')) {
                count++;
                const stem = entry.name.slice(0, -3);
                const module = stem === '__init__' ? path.basename(dir) : stem;
                const list = files.get(module);
                if (list) list.push(full); else files.set(module, [full]);
            }
        }
    };
    walk(root);
    projectFileCache.set(root, { version, files });
    return { root, files };
}

/**
 * An import that no source root explains (`from app.services import llm` in a
 * test run with the server directory on sys.path, or `import analyze` after a
 * `sys.path.insert`): the project's own file when exactly one file has that
 * module path. A dotted name must match its whole path; a plain name is taken
 * only in a file that edits sys.path. Two candidates mean no edge.
 */
function resolvePyImportBySuffix(moduleName: string, importedNames: string[], root: Parser.SyntaxNode, absFilePath: string, version: number | undefined): string[] {
    const segments = moduleName.split('.');
    if (segments.length === 1 && !/\bsys\.path\b/.test(root.text)) return [];
    const project = projectModules(absFilePath, version);
    if (!project) return [];
    const suffix = (names: string[]) => names.join('/');
    const matches = (names: string[]): string[] => (project.files.get(names[names.length - 1]) ?? [])
        .filter(f => {
            const rel = path.relative(project.root, f).replace(/\\/g, '/').replace(/\/__init__\.py$|\.py$/, '');
            return rel === suffix(names) || rel.endsWith('/' + suffix(names));
        });
    const own = matches(segments);
    const found: string[] = [];
    if (own.length === 1) found.push(own[0]);
    // `from app.services import llm`: the name may itself be a module.
    for (const name of importedNames) {
        const sub = matches([...segments, name]);
        if (sub.length === 1) found.push(sub[0]);
    }
    return found;
}

/**
 * Resolves an absolute import of the project's own code (`from pkg.util
 * import x`, `from pkg import util`, `import pkg.util`) to the files that
 * exist for it, and emits `depends_on` edges to them. Returns false when no
 * such file exists, i.e. the import is of an installed package.
 */
function resolvePyAbsoluteImport(
    moduleName: string,
    importedNames: string[],
    fromQName: string,
    edges: RawCodeEdge[],
    absFilePath?: string,
    tree?: Parser.SyntaxNode,
    version?: number
): boolean {
    if (!absFilePath) return false;
    const found: string[] = [];
    const moduleFiles = (base: string) => [`${base}.py`, path.join(base, '__init__.py')].filter(f => fs.existsSync(f));
    for (const root of pySourceRoots(absFilePath)) {
        const target = path.join(root, ...moduleName.split('.'));
        const own = moduleFiles(target);
        if (own.length === 0) continue;
        found.push(...own);
        // `from pkg import util`: an imported name may itself be a submodule.
        for (const name of importedNames) found.push(...moduleFiles(path.join(target, name)));
        break;
    }
    if (found.length === 0 && tree) found.push(...resolvePyImportBySuffix(moduleName, importedNames, tree, absFilePath, version));
    for (const file of found) {
        edges.push({ from_qname: fromQName, to_qname: toCanonical(file), edge_type: 'depends_on', dynamic: false });
    }
    return found.length > 0;
}

export const pythonDescriptor: LanguageDescriptor = {
    name: 'python',
    extensions: ['py'],
    grammarModule: 'tree-sitter-python',
    queryFile: 'python.scm',
    captureMap: [
        ['class', 'class'],
        ['function', 'function'],
        ['method', 'method']
    ],
    defaultSymbolType: 'field',
    decisionPoints: [
        'if_statement', 'elif_clause', 'for_statement', 'while_statement',
        'case_clause', 'except_clause', 'conditional_expression', 'boolean_operator'
    ],
    resolveImport(node, fromQName, edges, captureName, absFilePath, version) {
        if (captureName === 'relation.inherits') {
            edges.push({ from_qname: fromQName, to_qname: node.text, edge_type: 'inherits', dynamic: false });
            return;
        }

        if (node.type === 'import_statement') {
            for (let i = 0; i < node.childCount; i++) {
                const child = node.child(i)!;
                const dotted = child.type === 'aliased_import' ? child.childForFieldName('name')
                    : child.type === 'dotted_name' ? child : null;
                if (dotted && !resolvePyAbsoluteImport(dotted.text, [], fromQName, edges, absFilePath, node.tree.rootNode, version)) {
                    edges.push({ from_qname: fromQName, to_qname: `pypi:${dotted.text.split('.')[0]}`, edge_type: 'depends_on', dynamic: false });
                }
            }
        } else if (node.type === 'import_from_statement') {
            const moduleNode = node.childForFieldName('module_name');
            if (!moduleNode) return;

            if (moduleNode.type === 'relative_import') {
                // Local/relative import: resolve to a sibling/ancestor .py file.
                resolvePyRelativeImport(node, moduleNode, fromQName, edges, absFilePath);
            } else {
                const importedNames: string[] = [];
                for (let i = 0; i < node.childCount; i++) {
                    const child = node.child(i)!;
                    if (node.fieldNameForChild(i) !== 'name') continue;
                    const nameNode = child.type === 'aliased_import' ? child.childForFieldName('name') : child;
                    if (nameNode) importedNames.push(nameNode.text);
                }
                if (!resolvePyAbsoluteImport(moduleNode.text, importedNames, fromQName, edges, absFilePath, node.tree.rootNode, version)) {
                    edges.push({ from_qname: fromQName, to_qname: `pypi:${moduleNode.text.split('.')[0]}`, edge_type: 'depends_on', dynamic: false });
                }
            }
        }
    },
    extractTestSpecs(root, filePath, fileQname): TestSpec[] {
        const specs: TestSpec[] = [];

        // `test_foo.py` / `foo_test.py` exercises `foo.py` (file-level target).
        const targetQname = inferProdFilePath(filePath);
        const addSpec = (fn: Parser.SyntaxNode, name: string, qnameKey: string): void => {
            specs.push({
                testQname: `${fileQname}#${qnameKey}`,
                title: name,
                targetQname,
                assertions: collectPyAsserts(fn),
                filePath,
                startLine: fn.startPosition.row + 1
            });
        };

        // pytest: top-level `def test_*`
        for (const fn of directChildrenOfType(root, 'function_definition')) {
            const name = pyFuncName(fn);
            if (name && name.startsWith('test_')) addSpec(fn, name, name);
        }

        // unittest: `def test_*` methods inside Test* / *TestCase classes
        for (const cls of directChildrenOfType(root, 'class_definition')) {
            const className = cls.childForFieldName('name')?.text ?? '';
            if (!isUnittestClass(className)) continue;
            const body = cls.childForFieldName('body');
            if (!body) continue;
            for (const fn of directChildrenOfType(body, 'function_definition')) {
                const name = pyFuncName(fn);
                if (name && name.startsWith('test_')) addSpec(fn, name, `${className}.${name}`);
            }
        }

        return specs;
    }
};
