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

/** The names `from m import a, b as c` takes, as written in the imported module (`a`, `b`). */
function importedNamesOf(stmt: Parser.SyntaxNode): string[] {
    const names: string[] = [];
    for (let i = 0; i < stmt.childCount; i++) {
        if (stmt.fieldNameForChild(i) !== 'name') continue;
        const child = stmt.child(i)!;
        const named = child.type === 'aliased_import' ? child.childForFieldName('name') : child;
        if (named) names.push(named.text);
    }
    if (stmt.descendantsOfType('wildcard_import').length > 0) names.push('*');
    return names;
}

/** Top-level names of the Python standard library: an import of one is never a file of the project found by path. */
const STANDARD_LIBRARY = new Set(['abc', 'antigravity', 'argparse', 'array', 'ast', 'asyncio', 'atexit', 'base64', 'bdb', 'binascii', 'bisect', 'builtins', 'bz2', 'cProfile', 'calendar', 'cmath', 'cmd', 'code', 'codecs', 'codeop', 'collections', 'colorsys', 'compileall', 'concurrent', 'configparser', 'contextlib', 'contextvars', 'copy', 'copyreg', 'csv', 'ctypes', 'curses', 'dataclasses', 'datetime', 'dbm', 'decimal', 'difflib', 'dis', 'doctest', 'email', 'encodings', 'ensurepip', 'enum', 'errno', 'faulthandler', 'fcntl', 'filecmp', 'fileinput', 'fnmatch', 'fractions', 'ftplib', 'functools', 'gc', 'genericpath', 'getopt', 'getpass', 'gettext', 'glob', 'graphlib', 'grp', 'gzip', 'hashlib', 'heapq', 'hmac', 'html', 'http', 'idlelib', 'imaplib', 'importlib', 'inspect', 'io', 'ipaddress', 'itertools', 'json', 'keyword', 'linecache', 'locale', 'logging', 'lzma', 'mailbox', 'marshal', 'math', 'mimetypes', 'mmap', 'modulefinder', 'msvcrt', 'multiprocessing', 'netrc', 'nt', 'ntpath', 'nturl2path', 'numbers', 'opcode', 'operator', 'optparse', 'os', 'pathlib', 'pdb', 'pickle', 'pickletools', 'pkgutil', 'platform', 'plistlib', 'poplib', 'posix', 'posixpath', 'pprint', 'profile', 'pstats', 'pty', 'pwd', 'py_compile', 'pyclbr', 'pydoc', 'pydoc_data', 'pyexpat', 'queue', 'quopri', 'random', 're', 'readline', 'reprlib', 'resource', 'rlcompleter', 'runpy', 'sched', 'secrets', 'select', 'selectors', 'shelve', 'shlex', 'shutil', 'signal', 'site', 'smtplib', 'socket', 'socketserver', 'sqlite3', 'sre_compile', 'sre_constants', 'sre_parse', 'ssl', 'stat', 'statistics', 'string', 'stringprep', 'struct', 'subprocess', 'symtable', 'sys', 'sysconfig', 'syslog', 'tabnanny', 'tarfile', 'tempfile', 'termios', 'textwrap', 'this', 'threading', 'time', 'timeit', 'tkinter', 'token', 'tokenize', 'tomllib', 'trace', 'traceback', 'tracemalloc', 'tty', 'turtle', 'turtledemo', 'types', 'typing', 'unicodedata', 'unittest', 'urllib', 'uuid', 'venv', 'warnings', 'wave', 'weakref', 'webbrowser', 'winreg', 'winsound', 'wsgiref', 'xml', 'xmlrpc', 'zipapp', 'zipfile', 'zipimport', 'zlib', 'zoneinfo']);

/** Whether the file changes sys.path in code (a call or an assignment), not in a comment or a string. */
function editsSysPath(root: Parser.SyntaxNode): boolean {
    return root.descendantsOfType('call').some(c => /^sys\.path\.(insert|append|extend)$/.test(c.childForFieldName('function')?.text ?? ''))
        || root.descendantsOfType(['assignment', 'augmented_assignment']).some(a => /^sys\.path(\[.*\])?$/.test(a.childForFieldName('left')?.text ?? ''));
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

    const emitModule = (segments: string[], names: string[]): void => {
        if (segments.length === 0) return;
        const targetBase = path.join(baseDir, ...segments);
        const candidates = [`${targetBase}.py`, path.join(targetBase, '__init__.py')];
        for (const candidate of candidates) {
            edges.push({ from_qname: fromQName, to_qname: toCanonical(candidate), edge_type: 'depends_on', dynamic: false, imported_names: names });
        }
    };

    const moduleDottedName = relativeImport.descendantsOfType('dotted_name')[0];
    if (moduleDottedName) {
        // `from .utils import x` / `from ..pkg.sub import y`
        const segments = moduleDottedName.text.split('.');
        const names = importedNamesOf(stmt);
        emitModule(segments, names);
        // `from .sub import utils`: a name may itself be a module of that package.
        for (const name of names) if (name !== '*') emitModule([...segments, name], [name]);
    } else {
        // `from . import z, w as v` — each imported name is a sibling module (or a name of the package's `__init__.py`).
        for (let i = 0; i < stmt.childCount; i++) {
            const child = stmt.child(i)!;
            if (stmt.fieldNameForChild(i) !== 'name') continue;
            const named = child.type === 'aliased_import' ? child.childForFieldName('name') : child.type === 'dotted_name' ? child : null;
            if (named) emitModule(named.text.split('.'), [named.text]);
        }
        // The names are also what `__init__.py` of the package defines or re-exports.
        const initTarget = path.join(baseDir, '__init__.py');
        edges.push({ from_qname: fromQName, to_qname: toCanonical(initTarget), edge_type: 'depends_on', dynamic: false, imported_names: importedNamesOf(stmt) });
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
const SKIPPED_DIRS = new Set(['node_modules', 'venv', 'env', 'virtualenv', 'pyvenv', '__pycache__', 'site-packages', 'dist', 'build', 'target', 'vendor', 'third_party', 'lib64']);
const MAX_PROJECT_PY_FILES = 20000;
/** One walk per project and batch: `version` is new for every batch, so a file created since the last one is seen. */
const projectFileCache = new Map<string, { version: number | undefined; files: Map<string, string[]>; declared: Set<string> }>();

/** The project's `.py` files by module name (`llm` for `llm.py` and for `llm/__init__.py`), found under the nearest ancestor with a `.git`. */
function projectModules(absFilePath: string, version: number | undefined): { root: string; files: Map<string, string[]>; declared: Set<string> } | undefined {
    let root = path.dirname(absFilePath);
    while (!fs.existsSync(path.join(root, '.git'))) {
        const up = path.dirname(root);
        if (up === root) return undefined;
        root = up;
    }
    const cached = projectFileCache.get(root);
    if (cached && version !== undefined && cached.version === version) return { root, files: cached.files, declared: cached.declared };
    const files = new Map<string, string[]>();
    let count = 0;
    const declarations: string[] = [];
    const walk = (dir: string): void => {
        let entries: fs.Dirent[];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const entry of entries) {
            if (count >= MAX_PROJECT_PY_FILES) return;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (!entry.name.startsWith('.') && !SKIPPED_DIRS.has(entry.name)) walk(full);
            } else if (entry.isFile() && (/^requirements.*\.txt$/i.test(entry.name) || entry.name === 'pyproject.toml' || entry.name === 'setup.cfg' || entry.name === 'setup.py' || (path.basename(dir) === 'requirements' && /\.txt$/i.test(entry.name)))) {
                declarations.push(full);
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
    const declared = declaredPackages(root, declarations);
    projectFileCache.set(root, { version, files, declared });
    return { root, files, declared };
}

/** Import names that differ from the distribution name (`PyYAML` is imported as `yaml`). Keys are normalized. */
const IMPORT_NAMES: Record<string, string[]> = {
    pyyaml: ['yaml'], pillow: ['pil'], beautifulsoup4: ['bs4'], scikit_learn: ['sklearn'], scikit_image: ['skimage'],
    opencv_python: ['cv2'], opencv_python_headless: ['cv2'], opencv_contrib_python: ['cv2'], python_dateutil: ['dateutil'],
    pyjwt: ['jwt'], protobuf: ['google'], python_dotenv: ['dotenv'], pymongo: ['bson', 'gridfs'], pycryptodome: ['crypto'],
    pyserial: ['serial'], setuptools: ['pkg_resources', 'setuptools'], psycopg2_binary: ['psycopg2'], mysqlclient: ['mysqldb'],
    python_multipart: ['multipart'], pyzmq: ['zmq'], attrs: ['attr', 'attrs'], python_slugify: ['slugify'], pywin32: ['win32api', 'win32con', 'win32com'],
    ruamel_yaml: ['ruamel'], msgpack_python: ['msgpack'], faiss_cpu: ['faiss'], tensorflow_cpu: ['tensorflow'], python_magic: ['magic'],
    pyqt5: ['pyqt5'], pyside6: ['pyside6'], discord_py: ['discord'], pytorch_lightning: ['pytorch_lightning'], sentence_transformers: ['sentence_transformers'],
};

/**
 * The strings of a literal Python list or dict of lists that starts at `at`, without the keys of a
 * dict; undefined when anything but strings, comments and punctuation is in it.
 */
function literalStrings(text: string, at: number, close: ']' | '}'): string[] | undefined {
    const token = /\s+|#[^\n]*|"([^"\n]*)"(\s*:)?|'([^'\n]*)'(\s*:)?|[,[\]}]/y;
    const found: string[] = [];
    let depth = 0;
    for (token.lastIndex = at; ;) {
        const m = token.exec(text);
        if (!m) return undefined;
        if (m[0] === close && depth === 0) return found;
        if (m[0] === '[') depth++;
        else if (m[0] === ']') depth--;
        else if (m[1] !== undefined && !m[2]) found.push(m[1]);
        else if (m[3] !== undefined && !m[4]) found.push(m[3]);
    }
}

/**
 * Packages the project says it installs, as the names an `import` uses: the lines of every
 * requirements*.txt and the dependency tables of every pyproject.toml (not the project's own
 * name, nor tool settings such as `pythonpath = ["backend"]`). Normalized like `my-pkg` to `my_pkg`;
 * a `google-*` distribution declares `google`.
 */
function declaredPackages(root: string, files: string[]): Set<string> {
    const names = new Set<string>();
    const add = (raw: string) => {
        const m = /^[A-Za-z0-9][A-Za-z0-9_.-]*/.exec(raw.trim());
        if (!m) return;
        const dist = m[0].toLowerCase().replace(/[-.]/g, '_');
        if (dist === 'python') return;
        names.add(dist);
        for (const alias of IMPORT_NAMES[dist] ?? []) names.add(alias);
        if (dist.startsWith('google_')) names.add('google');
    };
    for (const file of files) {
        let text: string;
        try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
        if (file.endsWith('setup.cfg')) {
            // [options] install_requires = and the indented lines under it, and every key of [options.extras_require].
            let reading = false, extras = false;
            for (const raw of text.split(/\r?\n/)) {
                const line = raw.trim();
                if (!line || line.startsWith('#') || line.startsWith(';')) continue;
                if (line.startsWith('[')) { extras = /^\[options\.extras_require\]/.test(line); reading = false; continue; }
                const key = /^([\w.-]+)\s*=(.*)$/.exec(raw);
                if (/^\S/.test(raw)) {
                    reading = !!key && (extras || ['install_requires', 'setup_requires', 'tests_require'].includes(key[1]));
                    if (reading) for (const one of key![2].split(';')[0].split(',')) add(one);
                } else if (reading) add(line);
            }
            continue;
        }
        if (file.endsWith('setup.py')) {
            // Only literal lists: install_requires=["a", "b[x]>=1"], extras_require={"dev": ["c"]}. Anything computed declares nothing.
            for (const m of text.matchAll(/\b(?:install_requires|setup_requires|tests_require)\s*=\s*\[/g)) {
                for (const one of literalStrings(text, m.index + m[0].length, ']') ?? []) add(one);
            }
            for (const m of text.matchAll(/\bextras_require\s*=\s*\{/g)) {
                for (const one of literalStrings(text, m.index + m[0].length, '}') ?? []) add(one);
            }
            continue;
        }
        if (file.toLowerCase().endsWith('.txt')) {
            for (const line of text.split(/\r?\n/)) if (!line.trim().startsWith('#') && !line.trim().startsWith('-')) add(line);
            continue;
        }
        let table = '';
        let inArray = false;
        for (const raw of text.split(/\r?\n/)) {
            const line = raw.replace(/(^|\s)#.*$/, '').trim();
            const header = /^\[\s*([^\]]+?)\s*\]$/.exec(line);
            if (header && !inArray) { table = header[1]; continue; }
            const poetry = /^tool\.poetry\.(?:group\.[^.]+\.)?(?:dev-)?dependencies$/.test(table);
            if (poetry) {
                const key = /^["']?([A-Za-z0-9][A-Za-z0-9_.-]*)["']?\s*=/.exec(line);
                if (key) add(key[1]);
                continue;
            }
            const listsRequirements = table === 'dependency-groups' || table === 'project.optional-dependencies'
                || (table === 'project' && /^(optional-)?dependencies\s*=/.test(line)) || inArray;
            if (!listsRequirements) continue;
            // Whole quoted strings only (a marker's `'3.10'` is inside one), and neither the value of a key
            // (`include-group = "app"`) nor a key (`"app" = ["pytest"]`).
            for (const m of line.matchAll(/"([^"]*)"|'([^']*)'/g)) {
                if (/=\s*$/.test(line.slice(0, m.index)) || /^\s*=/.test(line.slice(m.index + m[0].length))) continue;
                add(m[1] ?? m[2]);
            }
            const opens = (line.match(/\[/g) ?? []).length, closes = (line.match(/\]/g) ?? []).length;
            if (/=\s*\[/.test(line)) inArray = opens > closes;
            else if (inArray && closes > opens) inArray = false;
        }
    }
    return names;
}

/**
 * An import that no source root explains (`from app.services import llm` in a
 * test run with the server directory on sys.path, or `import analyze` after a
 * `sys.path.insert`): the project's own file when exactly one file has that
 * module path. A dotted name must match its whole path; a plain name is taken
 * only in a file that edits sys.path. Two candidates mean no edge.
 */
function resolvePyImportBySuffix(moduleName: string, importedNames: string[], root: Parser.SyntaxNode, absFilePath: string, version: number | undefined): Array<{ file: string; names: string[] }> {
    const segments = moduleName.split('.');
    const first = segments[0];
    if (STANDARD_LIBRARY.has(first)) return [];
    if (segments.length === 1 && !editsSysPath(root)) return [];
    const project = projectModules(absFilePath, version);
    if (!project || project.declared.has(first.toLowerCase().replace(/[-.]/g, '_'))) return [];
    const suffix = (names: string[]) => names.join('/');
    const matches = (names: string[]): string[] => (project.files.get(names[names.length - 1]) ?? [])
        .filter(f => {
            const rel = path.relative(project.root, f).replace(/\\/g, '/').replace(/\/__init__\.py$|\.py$/, '');
            return rel === suffix(names) || rel.endsWith('/' + suffix(names));
        });
    const own = matches(segments);
    const found: Array<{ file: string; names: string[] }> = [];
    if (own.length === 1) found.push({ file: own[0], names: importedNames });
    // `from app.services import llm`: the name may itself be a module.
    for (const name of importedNames) {
        const sub = matches([...segments, name]);
        if (sub.length === 1) found.push({ file: sub[0], names: [name] });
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
    const found: Array<{ file: string; names: string[] }> = [];
    const moduleFiles = (base: string) => [`${base}.py`, path.join(base, '__init__.py')].filter(f => fs.existsSync(f));
    for (const root of pySourceRoots(absFilePath)) {
        const target = path.join(root, ...moduleName.split('.'));
        const own = moduleFiles(target);
        if (own.length === 0) continue;
        found.push(...own.map(file => ({ file, names: importedNames })));
        // `from pkg import util`: an imported name may itself be a submodule.
        for (const name of importedNames) found.push(...moduleFiles(path.join(target, name)).map(file => ({ file, names: [name] })));
        break;
    }
    if (found.length === 0 && tree) found.push(...resolvePyImportBySuffix(moduleName, importedNames, tree, absFilePath, version));
    for (const { file, names } of found) {
        edges.push({ from_qname: fromQName, to_qname: toCanonical(file), edge_type: 'depends_on', dynamic: false, imported_names: names });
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
                if (node.descendantsOfType('wildcard_import').length > 0) importedNames.push('*');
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
