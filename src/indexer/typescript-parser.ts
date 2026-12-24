/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import * as ts from 'typescript';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { CodeParser, DeltaGraph, RawCodeEdge, TestSpec, memberKey, seenKey, valueKey } from './types';

import { CodeNode, SymbolType, Visibility } from '../types';
import { MetricsCalculator } from './metrics-calculator';
import { isDeclaredMethod, TS_EXTENSIONS, declarationName, accessorPair, declaredRange, definedFunction, functionOwner, isLocalValue, mainDeclaration, typedObjectOwner, typedObjectType } from './typescript-names';
import { calculateChecksum } from '../utils/checksum';
import { importPathKey, toCanonical } from '../utils/paths';
import { TypeScriptConfigs, ResolutionConfig } from './typescript-config';

/** Compiler options shared by every parse — identical to the former per-file ts.createProgram call. */
const PARSER_COMPILER_OPTIONS: ts.CompilerOptions = {
    // Do not look for packages that replace TypeScript's lib files: that was a search of the disk
    // for each lib and file parsed, a quarter of the time, and it went by the server's own folder.
    libReplacement: false,
    target: ts.ScriptTarget.Latest,
    module: ts.ModuleKind.CommonJS,
    esModuleInterop: true,
    allowJs: true,
    jsx: ts.JsxEmit.Preserve,
    skipLibCheck: true,
    noEmit: true,
    types: [],
    lib: ['lib.esnext.d.ts']
};

/**
 * Cache key for the LanguageService script maps. The host is queried with
 * TypeScript's normalized file names ('/' separators), while callers pass native
 * paths ('\\' on Windows). Without one shared key the host never saw a version
 * bump on Windows and kept serving the stale snapshot. win32 file systems are
 * case-insensitive, so the key is case-folded there too.
 */
function normalizeKey(p: string): string {
    const slashed = p.replace(/\\/g, '/');
    return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
}

/** Directory of TypeScript's lib.*.d.ts files, as a cache key prefix. */
const LIB_DIR = `${normalizeKey(path.dirname(ts.getDefaultLibFilePath(PARSER_COMPILER_OPTIONS)))}/`;

/** True when `file` is `dir` or below it ('/' separators or native, case folded on Windows). */
function isInside(dir: string, file: string): boolean {
    const d = normalizeKey(dir).replace(/\/$/, '');
    const f = normalizeKey(file);
    return f === d || f.startsWith(`${d}/`);
}

/** Modification time and size of a file, and for one written just now its content; undefined when it does not exist. */
function diskStamp(fileName: string): string | undefined {
    const stat = fs.statSync(fileName, { throwIfNoEntry: false });
    if (!stat?.isFile()) return undefined;
    // Written just now: two writes within one clock tick can leave the same time and size (see fileStamp).
    const settled = Date.now() - stat.mtimeMs > 2000;
    return `${stat.mtimeMs}:${stat.size}${settled ? '' : `:${calculateChecksum(fs.readFileSync(fileName, 'utf8'))}`}`;
}

/**
 * A document registry that keeps parsed files. The service has one root, the
 * file being parsed, so each parse drops the files the previous root alone
 * imported (the type declarations of `typescript`, `@types/node`, sibling
 * modules) and the next one reads and parses them again, the dominant cost of
 * a batch. A kept file is returned only while its version, the hash of its
 * content, is the one asked for; otherwise the registry parses it again, so
 * what a parse sees is what it saw without the keeping. The price is memory:
 * one SourceFile per file ever imported.
 */
function retainingRegistry(): { registry: ts.DocumentRegistry; retained: () => number } {
    const registry = ts.createDocumentRegistry();
    const files = new Set<string>();
    const keep = <A extends unknown[], R>(fn: (fileName: string, ...rest: A) => R) => (fileName: string, ...rest: A): R => {
        files.add(fileName);
        return fn(fileName, ...rest);
    };
    return {
        registry: {
            ...registry,
            acquireDocument: keep(registry.acquireDocument.bind(registry) as (f: string, ...r: any[]) => ts.SourceFile) as ts.DocumentRegistry['acquireDocument'],
            acquireDocumentWithKey: keep(registry.acquireDocumentWithKey.bind(registry) as (f: string, ...r: any[]) => ts.SourceFile) as ts.DocumentRegistry['acquireDocumentWithKey'],
            updateDocument: keep(registry.updateDocument.bind(registry) as (f: string, ...r: any[]) => ts.SourceFile) as ts.DocumentRegistry['updateDocument'],
            updateDocumentWithKey: keep(registry.updateDocumentWithKey.bind(registry) as (f: string, ...r: any[]) => ts.SourceFile) as ts.DocumentRegistry['updateDocumentWithKey'],
            releaseDocument: () => {},
            releaseDocumentWithKey: () => {},
        },
        retained: () => files.size,
    };
}

/**
 * Files the retaining registry may hold at the start of a batch. About 83 KB of
 * heap per file was measured, so a long-running server would otherwise grow
 * with every file it ever resolved; past this the next batch starts over with
 * a new service (its first parses read the shared files again).
 */
const MAX_RETAINED_FILES = 2000;

/** An expression without parentheses, `!`, `as` and `satisfies` around it: the same value. */
function withoutWrapping(expression: ts.Expression): ts.Expression {
    let e = expression;
    while (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isTypeAssertionExpression(e)) e = e.expression;
    return e;
}

/** Whether an object literal is the left side of a destructuring assignment, `({ a, b: { c } } = x)`, or of a `for ... of`. */
function isAssignmentPattern(literal: ts.Node): boolean {
    let node = literal;
    while (ts.isParenthesizedExpression(node.parent)) node = node.parent;
    const parent = node.parent;
    if (ts.isBinaryExpression(parent)) return parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.left === node;
    if (ts.isForOfStatement(parent)) return parent.initializer === node;
    if (ts.isPropertyAssignment(parent)) return isAssignmentPattern(parent.parent);
    return ts.isArrayLiteralExpression(parent) && isAssignmentPattern(parent);
}

/** Whether an expression is a value that goes somewhere: an argument, an element or property, what is returned or assigned. */
function isHandedOver(expression: ts.Expression): boolean {
    let node: ts.Node = expression, parent = node.parent;
    for (; ; node = parent, parent = parent.parent) {
        if (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isSatisfiesExpression(parent) || ts.isNonNullExpression(parent) || ts.isTypeAssertionExpression(parent)) continue;
        if (ts.isConditionalExpression(parent) && parent.condition !== node) continue;
        if (ts.isBinaryExpression(parent) && [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(parent.operatorToken.kind)) {
            // `run && run()`: the left side of && is only tested.
            if (parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && parent.left === node) return false;
            continue;
        }
        break;
    }
    if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) return parent.expression !== node;
    if (ts.isPropertyAssignment(parent)) return parent.initializer === node && !isAssignmentPattern(parent.parent);
    if (ts.isVariableDeclaration(parent) || ts.isPropertyDeclaration(parent) || ts.isParameter(parent) || ts.isBindingElement(parent)) return parent.initializer === node;
    if (ts.isArrayLiteralExpression(parent)) return !isAssignmentPattern(parent) && !isDependencyList(parent);
    if (ts.isArrowFunction(parent)) return parent.body === node;
    if (ts.isBinaryExpression(parent)) return parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.right === node;
    return ts.isReturnStatement(parent) || ts.isJsxExpression(parent);
}

/** The `[save, id]` of `useEffect(() => ..., [save, id])`: React compares these values and runs none of them. */
function isDependencyList(list: ts.ArrayLiteralExpression): boolean {
    const call = list.parent;
    if (!ts.isCallExpression(call) || call.arguments.length < 2 || call.arguments[call.arguments.length - 1] !== list) return false;
    const callee = ts.isPropertyAccessExpression(call.expression) ? call.expression.name : call.expression;
    return ts.isIdentifier(callee) && /^use[A-Z]/.test(callee.text);
}

/**
 * `import("./lib.mjs?t=" + Date.now())` loads ./lib.mjs anew: the query is not part of the file's name, and
 * the compiler looks for no file behind an expression. Read as `import("./lib.mjs",    Date.now())`, of the same
 * length. Only a query with a value: `?raw` and `?url` of a bundler give something else than the module.
 */
function withoutImportQueries(source: string): string {
    if (!/\bimport\s*\([^)]*\?/.test(source)) return source;
    return source
        .replace(/(\bimport\s*\(\s*)(["'])([^"'?\n\\]+)\?([^"'\n\\]*)\2(\s*\+)?/g, (all, open: string, quote: string, file: string, query: string, plus?: string) =>
            query.includes('=') || (plus && query === '') ? `${open}${quote}${file}${quote}${plus ? ',' : ''}`.padEnd(all.length) : all)
        .replace(/(\bimport\s*\(\s*)`([^`?$\n\\]+)\?([^`$\n\\]*)(?:\$\{([^`{}\n]*)\}([^`$\n\\]*))?`/g, (all, open: string, file: string, query: string, value?: string) =>
            query.includes('=') || (value !== undefined && query === '') ? `${open}"${file}"${value !== undefined ? `, ${value}` : ''}`.padEnd(all.length) : all);
}

/** Whether a declaration is one the graph has a node for. */
function isSymbolDeclaration(declaration: ts.Node): boolean {
    return ts.isClassDeclaration(declaration) || ts.isInterfaceDeclaration(declaration) || ts.isMethodDeclaration(declaration)
        || isDeclaredMethod(declaration) || ts.isFunctionDeclaration(declaration) || !!definedFunction(declaration)
        || ts.isConstructorDeclaration(declaration)
        || (ts.isVariableDeclaration(declaration) && !!typedObjectType(declaration));
}

/**
 * Whether an initializer is a module (`await import(x)`, `require(x)`) or `Object.freeze(...)`: what no code
 * can change a property of. A freeze is shallow: it says nothing about a property of a property (`depth` 2).
 */
function holdsFixedObject(init: ts.Expression, depth: number): boolean {
    let e: ts.Expression = init;
    while (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAwaitExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e)) e = e.expression;
    if (!ts.isCallExpression(e)) return false;
    if (e.expression.kind === ts.SyntaxKind.ImportKeyword) return true;
    if (ts.isIdentifier(e.expression)) return e.expression.text === 'require';
    return depth === 1 && ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === 'freeze'
        && ts.isIdentifier(e.expression.expression) && e.expression.expression.text === 'Object';
}

/** Stands for all of a type alias among DeltaGraph.members: a file that imports the alias is resolved again when it changes. */
const aliasMember = (name: string): string => `type ${name}`;

/**
 * Every name a file exports and where it comes from, one line each, sorted: `run = here` for
 * a function or class of its own, `run = run from './x'` for a re-export, `* = * from './x'` for
 * a star. A value is written out as it is declared, types included, without function bodies
 * and literal values, and in brackets the imports, constants and type aliases it draws on.
 * Nothing else may be left out: what is not in the line can change without waking an importer.
 * See DeltaGraph.exports. The members of its classes and interfaces are written out the same way
 * (DeltaGraph.members), each as a hash, and so is what a type alias stands for (see aliasMember).
 */
function outlineOf(sourceFile: ts.SourceFile): { exports: string[]; members: Record<string, string> } {
    const lines = new Set<string>();
    const text = (n: ts.Node) => n.getText(sourceFile).replace(/\s+/g, ' ');
    const imported = new Map<string, string>();
    const values = new Map<string, ts.VariableDeclaration>();
    const aliases = new Map<string, ts.TypeNode>();
    const namesIn = (name: ts.BindingName): string[] => ts.isIdentifier(name) ? [name.text]
        : name.elements.flatMap(e => ts.isBindingElement(e) ? namesIn(e.name) : []);
    for (const statement of sourceFile.statements) {
        if (ts.isImportDeclaration(statement) && statement.importClause) {
            const from = text(statement.moduleSpecifier), { name, namedBindings } = statement.importClause;
            const type = statement.importClause.isTypeOnly ? 'type ' : '';
            if (name) imported.set(name.text, `${type}default from ${from}`);
            if (namedBindings && ts.isNamespaceImport(namedBindings)) imported.set(namedBindings.name.text, `${type}* from ${from}`);
            else if (namedBindings) for (const e of namedBindings.elements) imported.set(e.name.text, `${type || e.isTypeOnly ? 'type ' : ''}${(e.propertyName ?? e.name).text} from ${from}`);
        } else if (ts.isImportEqualsDeclaration(statement)) {
            imported.set(statement.name.text, text(statement.moduleReference));
        } else if (ts.isVariableStatement(statement)) {
            for (const d of statement.declarationList.declarations) for (const name of namesIn(d.name)) values.set(name, d);
        } else if (ts.isTypeAliasDeclaration(statement)) aliases.set(statement.name.text, statement.type);
    }
    const isBody = (n: ts.Node) => (ts.isFunctionLike(n) && !ts.isTypeNode(n) && !ts.isTypeElement(n)) || ts.isClassLike(n);
    const isImportCall = (n: ts.Node) => ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === 'require'));
    /** The text of a node without function bodies, literal values and comments. */
    const outline = (n: ts.Node): string => {
        if (isBody(n)) return ts.isMethodDeclaration(n) || ts.isAccessor(n) ? `${text(n.name)}()` : 'function';
        if (isImportCall(n)) return text(n);
        if (ts.isLiteralExpression(n) || ts.isJsxText(n) || ts.isTemplateHead(n) || ts.isTemplateMiddleOrTemplateTail(n)) {
            const isName = ts.isElementAccessExpression(n.parent) || ts.isLiteralTypeNode(n.parent) || (ts.isPropertyAssignment(n.parent) && n.parent.name === n);
            return isName ? text(n) : '0';
        }
        let out = '', at = n.getStart(sourceFile), children = 0;
        const between = (to: number) => sourceFile.text.slice(at, to).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '').replace(/\s+/g, ' ');
        ts.forEachChild(n, child => { children++; out += between(child.getStart(sourceFile)) + outline(child); at = child.getEnd(); });
        return children === 0 ? text(n) : out + between(n.getEnd());
    };
    /** What the names in a node stand for, through constants and type aliases of the file, to its imports. */
    const originsOf = (node: ts.Node, seen: Set<string>): string[] => {
        const found: string[] = [];
        const visit = (n: ts.Node): void => {
            if (isBody(n)) return;
            if (ts.isPropertyAccessExpression(n)) return visit(n.expression);
            if (ts.isPropertyAssignment(n) && !ts.isComputedPropertyName(n.name)) return visit(n.initializer);
            if (ts.isIdentifier(n) && !seen.has(n.text)) {
                const from = imported.get(n.text), declared = values.get(n.text) ?? aliases.get(n.text);
                if (from || declared) seen.add(n.text);
                if (from) found.push(`${n.text}: ${from}`);
                else if (declared) found.push(`${n.text}: ${outline(declared)}`, ...originsOf(declared, seen));
            }
            ts.forEachChild(n, visit);
        };
        visit(node);
        return found;
    };
    const written = (node: ts.Node, seen: Set<string> = new Set()): string => {
        const origins = originsOf(node, seen), shown = outline(node);
        const whole = shown + (origins.length > 0 ? ` [${origins.join('; ')}]` : '');
        if (whole.length <= 2000) return whole;
        // A large table: told apart by a hash; the imports and the members taken are still looked up by name.
        const members = [...new Set(whole.match(/\.\w+/g) ?? [])].join(' ');
        return `${createHash('sha1').update(whole).digest('hex')} ${members} [${[...originsOf(node, new Set())].filter(o => / from /.test(o) && o.length < 200).join('; ')}]`;
    };
    const taken = (expr: ts.Node): string => { const w = written(expr); return w === 'function' || w === '0' ? 'here' : w; };
    const local = (name: string): string => {
        const from = imported.get(name), value = values.get(name);
        if (from || !value) return from ?? 'here';
        if (!value.type && value.initializer && ts.isIdentifier(value.name)) return taken(value.initializer);
        return written(value, new Set(namesIn(value.name)));
    };
    const has = (n: ts.Node, kind: ts.SyntaxKind) => ts.canHaveModifiers(n) && !!ts.getModifiers(n)?.some(m => m.kind === kind);
    for (const statement of sourceFile.statements) {
        if (ts.isExportDeclaration(statement)) {
            const from = statement.moduleSpecifier && text(statement.moduleSpecifier), clause = statement.exportClause;
            const type = statement.isTypeOnly ? 'type ' : '';
            if (!clause) { lines.add(`* = ${type}* from ${from}`); continue; }
            if (ts.isNamespaceExport(clause)) { lines.add(`${clause.name.text} = ${type}* from ${from}`); continue; }
            for (const e of clause.elements) {
                const source = (e.propertyName ?? e.name).text, kind = type || e.isTypeOnly ? 'type ' : '';
                const origin = from ? `${source} from ${from}` : local(source);
                // Which of the file's own symbols a name stands for can change too.
                lines.add(`${e.name.text} = ${kind}${!from && source !== e.name.text ? `${source} of ${origin}` : origin}`);
            }
        } else if (ts.isExportAssignment(statement)) {
            lines.add(`default = ${taken(statement.expression)}`);
        } else if (ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression) && /^(module ?\. ?)?exports\b/.test(text(statement.expression.left))) {
            // `module.exports = require('./x')`, `exports.run = lib.run`, `module.exports = { run }`
            const { left, right } = statement.expression;
            const target = text(left).replace(/\s/g, '');
            if (ts.isObjectLiteralExpression(right) && /^(module\.)?exports$/.test(target)) {
                for (const property of right.properties) {
                    if (ts.isSpreadAssignment(property)) lines.add(`* = ${taken(property.expression)}`);
                    else if (property.name) {
                        const name = ts.isStringLiteral(property.name) ? property.name.text : text(property.name);
                        lines.add(`${name} = ${ts.isShorthandPropertyAssignment(property) ? local(name) : ts.isPropertyAssignment(property) ? taken(property.initializer) : 'here'}`);
                    }
                }
            } else lines.add(`${/^(?:module\.)?exports\.(\w+)$/.exec(target)?.[1] ?? '*'} = ${taken(right)}`);
        } else if (has(statement, ts.SyntaxKind.ExportKeyword)) {
            if (ts.isVariableStatement(statement)) {
                for (const d of statement.declarationList.declarations) for (const name of namesIn(d.name)) lines.add(`${name} = ${local(name)}`);
            } else if (ts.isImportEqualsDeclaration(statement)) lines.add(`${statement.name.text} = ${local(statement.name.text)}`);
            else if (has(statement, ts.SyntaxKind.DefaultKeyword)) lines.add('default = here');
            else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)
                || ts.isEnumDeclaration(statement) || ts.isModuleDeclaration(statement)) && statement.name) lines.add(`${statement.name.text} = here`);
        }
    }
    const members: Record<string, string> = {};
    const collect = (n: ts.Node): void => {
        const holder = ts.isTypeAliasDeclaration(n) && ts.isTypeLiteralNode(n.type) ? n.type : ts.isClassLike(n) || ts.isInterfaceDeclaration(n) ? n : undefined;
        if (ts.isTypeAliasDeclaration(n)) members[`${n.name.text}.${aliasMember(n.name.text)}`.toLowerCase()] = createHash('sha1').update(text(n)).digest('hex').slice(0, 12);
        const owner = ts.isTypeAliasDeclaration(n) || ts.isClassLike(n) || ts.isInterfaceDeclaration(n) ? n.name : undefined;
        if (holder && owner) {
            const add = (name: ts.Node, member: ts.Node) => {
                const key = `${owner.text}.${text(name)}`.toLowerCase();
                const isStatic = has(member, ts.SyntaxKind.StaticKeyword) ? 'static ' : '';
                members[key] = createHash('sha1').update(`${members[key] ?? ''}${isStatic}${member.kind} ${written(member)}`).digest('hex').slice(0, 12);
            };
            for (const member of holder.members) {
                if (member.name) add(member.name, member);
                else if (ts.isConstructorDeclaration(member)) for (const p of member.parameters) if (ts.isParameterPropertyDeclaration(p, member)) add(p.name, p);
            }
        }
        ts.forEachChild(n, collect);
    };
    collect(sourceFile);
    return { exports: [...lines].sort(), members };
}

/** How many steps a value is followed before giving up. */
const MAX_FOLLOW_DEPTH = 24;

/** The one value a function returns, or undefined when it returns none or several. */
function singleReturn(fn: ts.FunctionLikeDeclaration): ts.Expression | undefined {
    if (!fn.body) return undefined;
    if (!ts.isBlock(fn.body)) return fn.body;
    const returns: ts.ReturnStatement[] = [];
    const collect = (n: ts.Node): void => {
        if (ts.isFunctionLike(n) || ts.isClassLike(n)) return;
        if (ts.isReturnStatement(n)) returns.push(n);
        ts.forEachChild(n, collect);
    };
    ts.forEachChild(fn.body, collect);
    return returns.length === 1 ? returns[0].expression : undefined;
}

export class TypeScriptParser implements CodeParser {
    private program: ts.Program | null = null;
    private typeChecker: ts.TypeChecker | null = null;

    // O-4: a single persistent LanguageService reused across every parse() in an
    // indexing run. Previously refreshProgram() called ts.createProgram() fresh
    // per file, which re-read and re-parsed the lib.*.d.ts files (the dominant
    // cost) every time. The LanguageService caches those between calls and only
    // rebuilds the program incrementally when a script version changes. The host
    // exposes exactly the file currently being parsed as the single root script,
    // so getProgram() yields a program with the same source-file set as the old
    // single-root createProgram() — parse/type-check output is unchanged.
    private languageService: ts.LanguageService | null = null;
    private retained: () => number = () => 0;
    // Files the resolutions of the file being parsed went through (see DeltaGraph.resolvedThrough).
    private throughFiles = new Set<string>();
    /** Files held before a new batch starts a new service; a test lowers it. */
    public maxRetainedFiles = MAX_RETAINED_FILES;
    /** How many times the service was started over (see maxRetainedFiles). */
    public serviceResets = 0;
    // Current root file (the one being parsed); the only entry in getScriptFileNames().
    private currentFile: string | null = null;
    // Per-file script version, bumped whenever a file's on-disk content changes so
    // the LanguageService invalidates and re-parses that file's SourceFile.
    private scriptVersions: Map<string, string> = new Map();
    // Snapshot/content cache keyed by file path for the current root file.
    private scriptSnapshots: Map<string, ts.IScriptSnapshot> = new Map();
    // What was on disk (mtime and size) when a file's snapshot was taken.
    private scriptStamps: Map<string, string> = new Map();
    // Files compared with the disk during the current batch, and that batch's version.
    private checkedScripts: Set<string> = new Set();
    private checkedVersion: number | null = null;
    private recheckImports = false;
    // Import lookups of the current batch: files do not appear or vanish within
    // one, and each batch starts with new caches (see refreshProgram).
    // One pair per tsconfig, since a lookup depends on the config's `paths`: a cache must not serve another config.
    private moduleCache!: ts.ModuleResolutionCache;
    private typeCache!: ts.TypeReferenceDirectiveResolutionCache;
    private cachesByConfig: Map<string, { moduleCache: ts.ModuleResolutionCache; typeCache: ts.TypeReferenceDirectiveResolutionCache }> = new Map();
    // `paths` and `baseUrl` of the config nearest to the file being parsed (the other options stay fixed).
    private configs = new TypeScriptConfigs(PARSER_COMPILER_OPTIONS);
    private resolution: ResolutionConfig = this.configs.fixed;
    // Repository root by folder, for deciding whether a linked workspace package is part of the project.
    private rootByDir: Map<string, string | null> = new Map();
    /** The repository root of the file being parsed, spelled as the project was opened. */
    private root: string | undefined;
    // Directory listings of the current batch (see listDirectory).
    private directoryCache: Map<string, fs.Dirent[] | null> = new Map();

    public supports(filePath: string): boolean {
        return TS_EXTENSIONS.some(ext => filePath.endsWith(ext));
    }

    private newResolutionCaches(): void {
        this.cachesByConfig.clear();
        this.configs.newBatch();
    }

    /** Points the compiler at the module resolution settings of the file about to be parsed. */
    private selectResolution(filePath: string): void {
        this.resolution = this.configs.forFile(filePath);
        this.root = this.repositoryRoot(path.dirname(filePath));
        let caches = this.cachesByConfig.get(this.resolution.key);
        if (!caches) {
            const canonical = (name: string) => normalizeKey(name);
            const moduleCache = ts.createModuleResolutionCache(process.cwd(), canonical, this.resolution.options);
            caches = {
                moduleCache,
                typeCache: ts.createTypeReferenceDirectiveResolutionCache(
                    process.cwd(), canonical, this.resolution.options, moduleCache.getPackageJsonInfoCache()),
            };
            this.cachesByConfig.set(this.resolution.key, caches);
        }
        this.moduleCache = caches.moduleCache;
        this.typeCache = caches.typeCache;
    }

    private ensureLanguageService(): ts.LanguageService {
        if (this.languageService) return this.languageService;
        this.newResolutionCaches();

        // The service reads these two, but its host type omits them.
        const host: ts.LanguageServiceHost & Pick<ts.CompilerHost, 'hasInvalidatedResolutions' | 'getModuleResolutionCache'> = {
            getScriptFileNames: () => (this.currentFile ? [this.currentFile] : []),
            getScriptVersion: (fileName) => {
                this.refreshImportedScript(fileName);
                return this.scriptVersions.get(normalizeKey(fileName)) ?? '0';
            },
            getScriptSnapshot: (fileName) => {
                this.refreshImportedScript(fileName);
                return this.scriptSnapshots.get(normalizeKey(fileName));
            },
            // An import that did not resolve may by now: its file was created.
            // Without this the service reuses the failed lookup for as long as
            // the importing file stays the same.
            hasInvalidatedResolutions: () => this.recheckImports,
            // The service builds a new program for every root file, and the
            // program a new resolution cache: the same imports, @types/node's
            // type references included, were looked up again file by file.
            // These share the lookups of a batch; see newResolutionCaches.
            getModuleResolutionCache: () => this.moduleCache,
            resolveModuleNameLiterals: (literals, containingFile, redirected, options, containingSourceFile) =>
                literals.map(literal => ts.resolveModuleName(literal.text, containingFile, options, host, this.moduleCache,
                    redirected, ts.getModeForUsageLocation(containingSourceFile, literal, options))),
            resolveTypeReferenceDirectiveReferences: (references, containingFile, redirected, options, containingSourceFile) =>
                references.map(reference => ts.resolveTypeReferenceDirective(
                    typeof reference === 'string' ? reference : reference.fileName, containingFile, options, host,
                    redirected, this.typeCache, ts.getModeForFileReference(reference, containingSourceFile?.impliedNodeFormat))),
            getCurrentDirectory: () => process.cwd(),
            getCompilationSettings: () => this.resolution.options,
            // A package that node_modules links to a folder of the project is that folder's files.
            realpath: p => this.projectPath(p),
            getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
            fileExists: ts.sys.fileExists,
            readFile: ts.sys.readFile,
            readDirectory: ts.sys.readDirectory,
            directoryExists: ts.sys.directoryExists,
            getDirectories: ts.sys.getDirectories,
        };

        const { registry, retained } = retainingRegistry();
        this.retained = retained;
        this.languageService = ts.createLanguageService(host, registry);
        return this.languageService;
    }

    /**
     * Re-reads a file the parsed one imports when it changed on disk. It may
     * have been edited or deleted since its snapshot was taken, and another
     * worker may have been the one to parse it: with the old snapshot, calls
     * into it resolve to what it used to contain. Compared once per batch.
     */
    private refreshImportedScript(fileName: string): void {
        const key = normalizeKey(fileName);
        if (this.checkedScripts.has(key)) return;
        this.checkedScripts.add(key);
        // The compiler's own lib files do not change under a running server.
        if (this.scriptSnapshots.has(key) && key.startsWith(LIB_DIR)) return;
        const stamp = diskStamp(fileName);
        if (stamp !== undefined && stamp === this.scriptStamps.get(key)) return;
        let content: string | undefined;
        try {
            content = stamp === undefined ? undefined : fs.readFileSync(fileName, 'utf8');
        } catch {
            content = undefined;
        }
        this.storeScript(key, content, stamp);
    }

    /** The text on disk of the file being parsed. */
    private currentText = '';

    /** Records a file's content (undefined: it does not exist) and the version the service compares. */
    private storeScript(key: string, content: string | undefined, stamp: string | undefined): void {
        if (stamp === undefined) this.scriptStamps.delete(key); else this.scriptStamps.set(key, stamp);
        if (content === undefined) {
            this.scriptSnapshots.delete(key);
            this.scriptVersions.set(key, 'missing');
            return;
        }
        const version = `len:${content.length}:hash:${this.cheapHash(content)}`;
        if (this.scriptSnapshots.has(key) && this.scriptVersions.get(key) === version) return;
        this.scriptSnapshots.set(key, ts.ScriptSnapshot.fromString(withoutImportQueries(content)));
        this.scriptVersions.set(key, version);
    }

    /** Drops the service, its registry and what was read for them; the next call builds new ones. */
    private startServiceOver(): void {
        this.languageService?.dispose();
        this.languageService = null;
        this.program = null;
        this.typeChecker = null;
        this.scriptSnapshots.clear();
        this.scriptVersions.clear();
        this.scriptStamps.clear();
        this.checkedScripts.clear();
        this.serviceResets++;
    }

    /**
     * O-4: points the persistent LanguageService at `filePath` as its single root
     * script and refreshes the cached Program/TypeChecker. The script version is
     * bumped when the file's content changes (or it is first seen) so the
     * incremental program re-parses only what actually changed.
     */
    private refreshProgram(filePath: string, version: number): void {
        if (this.languageService && version !== this.checkedVersion && this.retained() > this.maxRetainedFiles) this.startServiceOver();
        const ls = this.ensureLanguageService();
        // TypeScript's own file-name form ('/' separators, case preserved).
        this.currentFile = filePath.replace(/\\/g, '/');
        const key = normalizeKey(filePath);

        this.recheckImports = version !== this.checkedVersion;
        if (version !== this.checkedVersion) {
            this.checkedVersion = version;
            this.checkedScripts.clear();
            this.directoryCache.clear();
            this.newResolutionCaches();
        }
        this.selectResolution(filePath);
        // The parsed file itself is always read. Its stamp is taken first: an
        // edit between the two is then seen as a change next time.
        const stamp = diskStamp(filePath);
        let content = '';
        try {
            content = fs.readFileSync(filePath, 'utf8');
        } catch {
            content = '';
        }
        this.currentText = content;
        this.storeScript(key, content, stamp);
        this.checkedScripts.add(key);

        this.program = ls.getProgram() ?? null;
        this.typeChecker = this.program ? this.program.getTypeChecker() : null;
    }

    /** Small non-cryptographic content hash used only to detect script-version changes. */
    private cheapHash(s: string): string {
        let h = 5381;
        for (let i = 0; i < s.length; i++) {
            h = ((h << 5) + h + s.charCodeAt(i)) | 0;
        }
        return (h >>> 0).toString(36);
    }

    public async parse(filePath: string, commit: string, version: number): Promise<DeltaGraph> {
        this.refreshProgram(filePath, version);
        const sourceFile = this.program!.getSourceFile(filePath);
        if (!sourceFile) throw new Error(`Source file not found: ${filePath}`);

        this.throughFiles = new Set();
        const nodes: CodeNode[] = [];
        const edges: RawCodeEdge[] = [];
        const sourceCode = this.currentText; // as on disk: the compiler's text may differ (withoutImportQueries)
        const canonicalFilePath = toCanonical(filePath);

        // 1. File Node
        const fileNode: CodeNode = {
            qualified_name: canonicalFilePath,
            symbol_type: 'file',
            language: 'typescript',
            file_path: filePath,
            start_line: 1,
            end_line: sourceCode.split('\n').length,
            visibility: 'public',
            is_generated: false,
            last_updated_commit: commit,
            version: version,
            checksum: this.calculateChecksum(sourceCode),
            loc: sourceCode.split('\n').length
        };
        nodes.push(fileNode);

        const visit = (node: ts.Node) => {
            // 2. Define Symbols (Node Extraction)
            // An interface's method signatures are nodes too: a call through an
            // interface-typed receiver resolves to them (its static target).
            // A function held by a variable or property is one as well.
            // A typed object literal (`const d: T = { run() {} }`) stands for a
            // value of T: a node that implements T, owning its members.
            const objectType = ts.isVariableDeclaration(node) ? typedObjectType(node) : undefined;
            if (objectType) {
                const objectQName = toCanonical(this.nameOf(node));
                nodes.push(this.createNode(node, sourceFile, objectQName, 'class', filePath, commit, version));
                edges.push({ from_qname: canonicalFilePath, to_qname: objectQName, edge_type: 'defines', dynamic: false });
                const typeSymbol = this.typeChecker?.getSymbolAtLocation(objectType.typeName);
                edges.push({
                    from_qname: objectQName,
                    to_qname: typeSymbol ? toCanonical(this.getName(this.resolveAlias(typeSymbol))) : objectType.typeName.getText(),
                    edge_type: 'implements',
                    dynamic: false
                });
            }
            if (ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isMethodDeclaration(node) || isDeclaredMethod(node) || ts.isFunctionDeclaration(node) || definedFunction(node) || mainDeclaration(node) === node) {
                const qname = toCanonical(this.nameOf(node));
                const type = this.getSymbolType(node);
                nodes.push(this.createNode(node, sourceFile, qname, type, filePath, commit, version));

                // Edge: file -> symbol (defines)
                edges.push({
                    from_qname: canonicalFilePath,
                    to_qname: qname,
                    edge_type: 'defines',
                    dynamic: false
                });

                // Edge: typed object literal -> its member (contains)
                const literalOwner = ts.isObjectLiteralExpression(node.parent) ? typedObjectOwner(node.parent) : undefined;
                if (literalOwner) {
                    edges.push({ from_qname: toCanonical(this.nameOf(literalOwner)), to_qname: qname, edge_type: 'contains', dynamic: false });
                }

                // Edge: class -> method/property (contains)
                if ((ts.isMethodDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isConstructorDeclaration(node) || ts.isAccessor(node)) &&
                    (ts.isClassDeclaration(node.parent) || ts.isClassExpression(node.parent))) {
                    const parentClass = node.parent;
                    if (ts.isClassDeclaration(parentClass)) {
                        edges.push({
                            from_qname: toCanonical(this.nameOf(parentClass)),
                            to_qname: qname,
                            edge_type: 'contains',
                            dynamic: false
                        });
                        // `new Foo()` names the class and runs its constructor: who uses
                        // what the constructor calls is found through the class.
                        if (ts.isConstructorDeclaration(node)) {
                            edges.push({
                                from_qname: toCanonical(this.nameOf(parentClass)),
                                to_qname: qname,
                                edge_type: 'calls',
                                dynamic: false,
                                call_site_line: sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1,
                                target_file_hint: filePath
                            });
                        }
                    }

                    // Edge: method -> parent method (overrides)
                    const heritageClause = parentClass.heritageClauses?.find(
                        c => c.token === ts.SyntaxKind.ExtendsKeyword
                    );
                    if (heritageClause && heritageClause.types.length > 0 && !ts.isConstructorDeclaration(node)) {
                        const methodName = ts.isComputedPropertyName(node.name) ? node.name.getText() : node.name.text;
                        awaitedNames.add(memberKey(methodName.toLowerCase()));
                        const parentType = this.typeChecker?.getTypeAtLocation(heritageClause.types[0]);
                        const parentPropSymbol = parentType?.getProperty(methodName);
                        if (parentPropSymbol) {
                            const parentDecl = parentPropSymbol.valueDeclaration ?? parentPropSymbol.declarations?.[0];
                            if (parentDecl) {
                                const parentFile = parentDecl.getSourceFile().fileName;
                                const parentClassSymbol = parentType?.symbol;
                                if (parentClassSymbol) {
                                    const parentClassQName = toCanonical(this.getName(parentClassSymbol));
                                    const parentMethodQName = `${parentClassQName}.${methodName}`;
                                    edges.push({
                                        from_qname: qname,
                                        to_qname: parentMethodQName,
                                        edge_type: 'overrides',
                                        dynamic: false,
                                        target_file_hint: parentFile
                                    });
                                }
                            }
                        }
                    }
                }

                // OOP Relationships (inherits / implements)
                if (ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node)) {
                    if (node.heritageClauses) {
                        for (const clause of node.heritageClauses) {
                            const edgeType = clause.token === ts.SyntaxKind.ExtendsKeyword ? 'inherits' : 'implements';
                            for (const typeNode of clause.types) {
                                // `import { Base } from './base'`: the class, not the name in this file.
                                const written = this.typeChecker?.getSymbolAtLocation(typeNode.expression);
                                const typeSymbol = written && this.resolveAlias(written);
                                if (typeSymbol) {
                                    edges.push({
                                        from_qname: qname,
                                        to_qname: toCanonical(this.getName(typeSymbol)),
                                        edge_type: edgeType,
                                        dynamic: false
                                    });
                                } else {
                                    // Fallback to text if symbol cannot be resolved (e.g. external)
                                    edges.push({
                                        from_qname: qname,
                                        to_qname: typeNode.expression.getText(),
                                        edge_type: edgeType,
                                        dynamic: false
                                    });
                                }
                            }
                        }
                    }
                }
            }

            // 3. Resolve Imports (Dependency Extraction - Task 4)
            if (ts.isImportDeclaration(node)) {
                const moduleSpecifier = node.moduleSpecifier;
                if (ts.isStringLiteral(moduleSpecifier)) {
                    const pkgName = moduleSpecifier.text;
                    // Only link to external packages (not relative imports)
                    // (an alias or a linked workspace package that resolves to a file of the project is that file, below)
                    if (!pkgName.startsWith('.') && !this.projectFileOf(moduleSpecifier, sourceFile)) {
                        const pkgNodeQName = `package:${pkgName}`;
                        edges.push({
                            from_qname: canonicalFilePath,
                            to_qname: pkgNodeQName,
                            edge_type: 'depends_on',
                            dynamic: false
                        });
                    }
                }
            }

            // 4. Resolve Calls (Edge Extraction)
            const callee = this.calleeOf(node);
            if (callee) this.resolveCall(node, callee, sourceFile, this.enclosingSymbol(node) ?? canonicalFilePath, edges);

            this.resolveHandedOver(node, sourceFile, canonicalFilePath, edges, awaitedNames);

            this.resolveAccessorUse(node, sourceFile, canonicalFilePath, edges, awaitedNames);

            if (ts.isImportSpecifier(node)) {
                // A type leaves no edge: without this nobody would tell the file that it is there now, another one, or gone.
                // Whatever the name stands for today, it may be a type tomorrow.
                const imported = this.typeChecker?.getSymbolAtLocation(node.name), target = imported && this.resolveAlias(imported);
                const declared = target !== imported ? target?.declarations?.[0] : undefined;
                if (declared ? !this.isLibraryFile(declared.getSourceFile()) : this.mayBeProjectModule(node.parent.parent.parent.moduleSpecifier)) {
                    const name = declared ? target!.getName() : (node.propertyName ?? node.name).text;
                    if (!declared) awaitedNames.add(name.toLowerCase());
                    awaitedNames.add(memberKey(aliasMember(name).toLowerCase()));
                }
            }

            const missing = this.missingExport(node);
            if (missing) awaitedNames.add(missing.toLowerCase());

            // 5. A module specifier that names a file of the project is a dependency on that file.
            const specifier = this.moduleSpecifierOf(node);
            if (specifier && /^\.{1,2}(\/|$)/.test(specifier.text)) {
                // The whole path, which only one file or folder can have: `types` alone is in too many imports.
                importWords.add(importPathKey(path.resolve(path.dirname(filePath), specifier.text)));
            } else if (specifier) {
                // An alias of `paths` or `baseUrl`: every path it could stand for.
                for (const candidate of this.resolution.candidates(specifier.text)) importWords.add(importPathKey(candidate));
                const linked = this.linkedPackagePath(specifier.text, path.dirname(filePath));
                if (linked) importWords.add(importPathKey(linked));
            }
            const imported = specifier && this.projectFileOf(specifier, sourceFile);
            if (imported && !importedFiles.has(imported)) {
                importedFiles.add(imported);
                edges.push({ from_qname: canonicalFilePath, to_qname: toCanonical(imported), edge_type: 'depends_on', dynamic: false });
            }

            ts.forEachChild(node, visit);
        };

        const importedFiles = new Set<string>();
        const importWords = new Set<string>();
        const awaitedNames = new Set<string>();
        visit(sourceFile);

        const testSpecs: TestSpec[] = [];
        if (this.isTestFile(filePath)) {
            this.emitTestEdges(sourceFile, filePath, canonicalFilePath, edges, testSpecs);
        }

        const own = importPathKey(filePath);
        const resolvedThrough = [...new Set([...this.throughFiles].map(f => importPathKey(f)))].filter(k => k !== own).sort();
        return { nodes, edges, testSpecs, importWords: [...importWords], resolvedThrough, ...outlineOf(sourceFile), awaitedNames: [...awaitedNames] };
    }

    /**
     * The name a node takes from a module that does not export it (yet): `b.run` of
     * `import * as b`, called or kept in a variable, and `const { run } = await import(...)`.
     */
    private missingExport(node: ts.Node): string | undefined {
        const checker = this.typeChecker;
        if (!checker) return undefined;
        const isModule = (n: ts.Node) => !!((checker.getTypeAtLocation(n).getSymbol()?.flags ?? 0) & ts.SymbolFlags.ValueModule);
        if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name)) {
            const used = (ts.isCallExpression(node.parent) && node.parent.expression === node) || (ts.isVariableDeclaration(node.parent) && node.parent.initializer === node);
            return used && !checker.getSymbolAtLocation(node) && isModule(node.expression) ? node.name.text : undefined;
        }
        if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && ts.isVariableDeclaration(node.parent.parent) && node.parent.parent.initializer) {
            const name = node.propertyName ?? node.name;
            if (!ts.isIdentifier(name)) return undefined;
            const from = checker.getTypeAtLocation(node.parent.parent.initializer);
            return (from.getSymbol()?.flags ?? 0) & ts.SymbolFlags.ValueModule && !from.getProperty(name.text) ? name.text : undefined;
        }
        return undefined;
    }

    /** Whether a specifier can lead to a file of the project, there or not: a package that is not installed cannot. */
    private mayBeProjectModule(specifier: ts.Expression): boolean {
        return ts.isStringLiteral(specifier) && (/^\.{1,2}(\/|$)/.test(specifier.text) || this.resolution.candidates(specifier.text).length > 0);
    }

    /** The string a node imports from: `import`, `export … from`, `import x = require()`, `import()`, `require()`, `import('x')` types. */
    private moduleSpecifierOf(node: ts.Node): ts.StringLiteralLike | undefined {
        let specifier: ts.Node | undefined;
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier;
        else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) specifier = node.moduleReference.expression;
        else if (ts.isCallExpression(node) && node.arguments.length > 0
            && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) specifier = node.arguments[0];
        else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) specifier = node.argument.literal;
        return specifier && ts.isStringLiteralLike(specifier) ? specifier : undefined;
    }

    /**
     * The file the compiler resolved a module specifier to, unless it is the file
     * itself, a library, or inside node_modules (packages are `package:` edges).
     */
    private projectFileOf(specifier: ts.StringLiteralLike, from: ts.SourceFile): string | undefined {
        const declaration = this.typeChecker?.getSymbolAtLocation(specifier)?.declarations?.[0] ?? this.resolvedFileOf(specifier, from);
        if (!declaration || !ts.isSourceFile(declaration) || declaration === from) return undefined;
        if (this.program!.isSourceFileDefaultLibrary(declaration) || /(^|\/)node_modules\//.test(declaration.fileName)) return undefined;
        // A workspace package that node_modules links to a folder of the project counts as the project's own file.
        if (this.program!.isSourceFileFromExternalLibrary(declaration)) {
            const root = this.repositoryRoot(path.dirname(from.fileName));
            if (!root || !isInside(root, declaration.fileName)) return undefined;
        }
        return declaration.fileName;
    }

    /**
     * The file behind a specifier that has no module symbol: a script without `import` or
     * `export` (`import './setup'`). It is a dependency too, and may become a module.
     */
    private resolvedFileOf(specifier: ts.StringLiteralLike, from: ts.SourceFile): ts.SourceFile | undefined {
        const program = this.program as unknown as { getResolvedModuleFromModuleSpecifier?(s: ts.StringLiteralLike, f: ts.SourceFile): ts.ResolvedModuleWithFailedLookupLocations | undefined };
        const resolved = program.getResolvedModuleFromModuleSpecifier?.(specifier, from)?.resolvedModule;
        return resolved && this.program!.getSourceFile(resolved.resolvedFileName);
    }

    /**
     * Where a path really is, but for a place inside the repository spelled
     * as the project was opened: through a link to its folder, or by a short
     * name (`C:/Users/RUNNER~1`). The index knows its files by that spelling.
     */
    private projectPath(p: string): string {
        const realOf = (f: string) => { try { return fs.realpathSync.native(f); } catch { return f; } };
        const real = realOf(p);
        if (this.root && !isInside(this.root, real)) {
            const realRoot = realOf(this.root);
            if (isInside(realRoot, real)) return path.join(this.root, path.relative(realRoot, real)).replace(/\\/g, '/');
        }
        return real.replace(/\\/g, '/');
    }

    /**
     * Where an import of a package linked into node_modules (a workspace
     * package) would find the file, when the link points into the repository:
     * `@app/core/sub` is `<real folder of @app/core>/sub`. A file added there
     * later is then found through importWords like any other.
     */
    private linkedPackagePath(specifier: string, fromDir: string): string | undefined {
        const parts = specifier.split('/');
        const name = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
        if (!name || name.startsWith('.')) return undefined;
        const rest = parts.slice(name.split('/').length).join('/');
        for (let dir = fromDir; ; dir = path.dirname(dir)) {
            const link = path.join(dir, 'node_modules', name);
            const stat = fs.lstatSync(link, { throwIfNoEntry: false });
            if (stat) {
                if (!stat.isSymbolicLink()) return undefined;
                const real = this.projectPath(link);
                if (!this.root || !isInside(this.root, real)) return undefined;
                return path.join(real, rest);
            }
            if (path.dirname(dir) === dir) return undefined;
        }
    }

    /** The nearest folder above a file that holds a `.git`; undefined when there is none. */
    private repositoryRoot(dir: string): string | undefined {
        const known = this.rootByDir.get(dir);
        if (known !== undefined) return known ?? undefined;
        const root = fs.existsSync(path.join(dir, '.git')) ? dir : path.dirname(dir) === dir ? undefined : this.repositoryRoot(path.dirname(dir));
        this.rootByDir.set(dir, root ?? null);
        return root;
    }

    /**
     * The entries of a directory, read once per batch: every test file of a
     * batch walks the same src/ tree to find its production file. Null when the
     * directory does not exist or cannot be read.
     */
    private listDirectory(dir: string): fs.Dirent[] | null {
        const cached = this.directoryCache.get(dir);
        if (cached !== undefined) return cached;
        let entries: fs.Dirent[] | null = null;
        try {
            if (fs.existsSync(dir)) entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch { /* unreadable: treated as absent, as before */ }
        this.directoryCache.set(dir, entries);
        return entries;
    }

    private isTestFile(filePath: string): boolean {
        // Match *.test.ts, *.test.js, *.spec.ts, *.spec.js and tsx/jsx variants
        if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(filePath)) {
            return true;
        }
        // Match paths containing /__tests__/ or \__tests__\
        if (filePath.includes('/__tests__/') || filePath.includes('\\__tests__\\')) {
            return true;
        }
        return false;
    }

    private inferProductionFilePath(testFilePath: string): string | null {
        // foo.test.ts → foo.ts, foo.spec.tsx → foo.tsx, etc.
        const testSpecMatch = testFilePath.match(/^(.*)\.(test|spec)\.([cm]?[jt]sx?)$/);
        if (testSpecMatch) {
            return `${testSpecMatch[1]}.${testSpecMatch[3]}`;
        }
        // path/__tests__/foo.ts → path/foo.ts
        const testsDir = testFilePath.replace('/__tests__/', '/').replace('\\__tests__\\', '\\');
        if (testsDir !== testFilePath) {
            return testsDir;
        }
        return null;
    }

    /**
     * Given a candidate path that may not exist (e.g. "tests/checksum.ts"),
     * resolve the actual production file path by:
     *   1. Using the candidate directly if it exists on disk.
     *   2. Searching src/, lib/, source/, app/ under the project root for a
     *      file whose basename matches the candidate's basename.
     * Returns null if no file can be found.
     */
    private resolveProductionFile(candidatePath: string, testFilePath: string): string | null {
        // Fast path: file already exists at the candidate location
        if (fs.existsSync(candidatePath)) return candidatePath;

        const basename = path.basename(candidatePath); // e.g. "checksum.ts"
        const ext = path.extname(basename);             // e.g. ".ts"
        const stem = path.basename(basename, ext);      // e.g. "checksum"
        const projectRoot = this.findProjectRoot(testFilePath);
        if (!projectRoot) return null;

        const searchDirs = ['src', 'lib', 'source', 'app'];

        // Slow path 1: exact basename match (e.g. checksum.ts → src/utils/checksum.ts)
        for (const dir of searchDirs) {
            const found = this.walkForFile(path.join(projectRoot, dir), basename);
            if (found) return found;
        }

        // P10-M-4 — Slow path 2: fuzzy stem match
        // Handles cases where test basename differs from production basename.
        // e.g. "tests/parser.test.ts" → candidate "tests/parser.ts" (stem="parser")
        // but actual file is "src/indexer/typescript-parser.ts" (contains "parser").
        // We search for any file whose name (without extension) contains the stem.
        for (const dir of searchDirs) {
            const found = this.walkForFileFuzzy(path.join(projectRoot, dir), stem, ext);
            if (found) return found;
        }
        return null;
    }

    /**
     * P10-M-4: Walk a directory tree looking for a file whose name (without extension)
     * contains `stem` and whose extension matches `ext`.
     * Returns the first match found (depth-first), or null.
     */
    private walkForFileFuzzy(dir: string, stem: string, ext: string): string | null {
        try {
            const entries = this.listDirectory(dir);
            if (!entries) return null;
            // Files before subdirectories so shallower matches win
            const files = entries.filter(e => !e.isDirectory());
            const dirs  = entries.filter(e => e.isDirectory());
            for (const entry of files) {
                if (path.extname(entry.name) === ext && path.basename(entry.name, ext).includes(stem)) {
                    return path.join(dir, entry.name);
                }
            }
            for (const entry of dirs) {
                const result = this.walkForFileFuzzy(path.join(dir, entry.name), stem, ext);
                if (result) return result;
            }
        } catch { /* ignore permission errors */ }
        return null;
    }

    /** Walk upward from filePath to find the nearest directory containing package.json */
    private findProjectRoot(filePath: string): string | null {
        let dir = path.dirname(filePath);
        for (let i = 0; i < 8; i++) {
            if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
            const parent = path.dirname(dir);
            if (parent === dir) break;
            dir = parent;
        }
        return null;
    }

    private walkForFile(dir: string, basename: string): string | null {
        try {
            const entries = this.listDirectory(dir);
            if (!entries) return null;
            for (const entry of entries) {
                const fullPath = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    const result = this.walkForFile(fullPath, basename);
                    if (result) return result;
                } else if (entry.name === basename) {
                    return fullPath;
                }
            }
        } catch { /* ignore permission errors */ }
        return null;
    }

    private emitTestEdges(sourceFile: ts.SourceFile, testFilePath: string, testFileQname: string, edges: RawCodeEdge[], testSpecs: TestSpec[]): void {
        const candidatePath = this.inferProductionFilePath(testFilePath);
        if (candidatePath === null) return;

        // Resolve to an actual file that exists on disk; skip if not found
        const prodFilePath = this.resolveProductionFile(candidatePath, testFilePath);
        if (prodFilePath === null) return;

        const prodFileQname = toCanonical(prodFilePath);

        // Always emit a file-level tests edge
        edges.push({
            from_qname: testFileQname,
            to_qname: prodFileQname,
            edge_type: 'tests',
            dynamic: false
        });

        // Walk AST looking for describe(...) calls
        const walkForDescribe = (node: ts.Node) => {
            if (
                ts.isCallExpression(node) &&
                ts.isIdentifier(node.expression) &&
                node.expression.text === 'describe' &&
                node.arguments.length > 0 &&
                ts.isStringLiteral(node.arguments[0])
            ) {
                const describeName = (node.arguments[0] as ts.StringLiteral).text;

                // Always emit edge for the full describe string
                edges.push({
                    from_qname: testFileQname,
                    to_qname: `${prodFileQname}#${describeName}`,
                    edge_type: 'tests',
                    dynamic: false,
                    target_file_hint: prodFilePath
                });

                // P10-M-2: If the describe name contains extra context after the
                // leading PascalCase identifier (e.g. "TypeScriptParser — edge detection"),
                // also emit a precise edge using only the leading identifier so that
                // get_related_tests can match the actual class/function symbol node.
                const leadingIdent = describeName.match(/^([A-Z][a-zA-Z0-9]+)/)?.[1];
                if (leadingIdent && leadingIdent !== describeName) {
                    edges.push({
                        from_qname: testFileQname,
                        to_qname: `${prodFileQname}#${leadingIdent}`,
                        edge_type: 'tests',
                        dynamic: false,
                        target_file_hint: prodFilePath
                    });
                }
            }
            ts.forEachChild(node, walkForDescribe);
        };

        walkForDescribe(sourceFile);

        // P7: Second pass — capture individual it()/test() specs, their assertions,
        // and the target symbol resolved from the enclosing describe() block name.
        const walkForSpecs = (node: ts.Node, describeTarget: string | undefined) => {
            let currentTarget = describeTarget;

            // Track enclosing describe() so nested it()/test() resolve to the right symbol.
            if (
                ts.isCallExpression(node) &&
                ts.isIdentifier(node.expression) &&
                node.expression.text === 'describe' &&
                node.arguments.length > 0 &&
                ts.isStringLiteral(node.arguments[0])
            ) {
                const describeName = (node.arguments[0] as ts.StringLiteral).text;
                // Use the leading PascalCase identifier as the precise symbol name,
                // mirroring the matching logic in walkForDescribe.
                const leadingIdent = describeName.match(/^([A-Z][a-zA-Z0-9]+)/)?.[1] ?? describeName;
                currentTarget = `${prodFileQname}#${leadingIdent}`;
            }

            // Detect it(...) / test(...) including it.each(...)/test.each(...) forms.
            const spec = this.extractSpecCall(node);
            if (spec) {
                const startLine = sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1;
                const assertions: string[] = [];
                this.collectAssertions(node, assertions);
                testSpecs.push({
                    testQname: testFileQname,
                    title: spec.title,
                    targetQname: currentTarget,
                    assertions,
                    filePath: testFilePath,
                    startLine
                });
            }

            ts.forEachChild(node, child => walkForSpecs(child, currentTarget));
        };

        walkForSpecs(sourceFile, undefined);
    }

    /**
     * P7: Recognizes an it()/test() call (and it.each()/test.each() variants) and
     * extracts the title string from the first argument. Returns null otherwise.
     */
    private extractSpecCall(node: ts.Node): { title: string } | null {
        if (!ts.isCallExpression(node)) return null;
        const expr = node.expression;

        let isSpec = false;
        if (ts.isIdentifier(expr) && (expr.text === 'it' || expr.text === 'test')) {
            isSpec = true;
        } else if (
            // it.each(...)(...) / test.each(...)(...) — the outer call's expression
            // is itself a call to it.each / test.each.
            ts.isCallExpression(expr) &&
            ts.isPropertyAccessExpression(expr.expression) &&
            ts.isIdentifier(expr.expression.expression) &&
            (expr.expression.expression.text === 'it' || expr.expression.expression.text === 'test') &&
            expr.expression.name.text === 'each'
        ) {
            isSpec = true;
        } else if (
            // it.only(...) / it.skip(...) / test.only(...) etc.
            ts.isPropertyAccessExpression(expr) &&
            ts.isIdentifier(expr.expression) &&
            (expr.expression.text === 'it' || expr.expression.text === 'test') &&
            (expr.name.text === 'only' || expr.name.text === 'skip')
        ) {
            isSpec = true;
        }

        if (!isSpec || node.arguments.length === 0) return null;
        const titleArg = node.arguments[0];
        if (!ts.isStringLiteralLike(titleArg)) return null;
        return { title: titleArg.text };
    }

    /**
     * P7: Walks a node subtree collecting normalized expect(...).<matcher>(...)
     * assertion strings. Skips nested it()/test() bodies so each spec only owns
     * its own assertions.
     */
    private collectAssertions(specNode: ts.Node, out: string[]): void {
        const walk = (node: ts.Node) => {
            // Don't descend into nested it()/test() calls — those own their assertions.
            if (node !== specNode && this.extractSpecCall(node)) return;

            if (ts.isCallExpression(node)) {
                const normalized = this.normalizeAssertion(node);
                if (normalized) out.push(normalized);
            }
            ts.forEachChild(node, walk);
        };
        ts.forEachChild(specNode, walk);
    }

    /**
     * P7: Normalizes an expect(subject).<...>.matcher(arg) call expression into a
     * compact string like "expect(result).toBe(42)" or "expect(fn).not.toThrow()".
     * Returns null if the call is not a recognizable expect() chain.
     */
    private normalizeAssertion(node: ts.CallExpression): string | null {
        const TRUNC = 80;
        const truncate = (s: string): string => {
            const compact = s.replace(/\s+/g, ' ').trim();
            return compact.length > TRUNC ? compact.slice(0, TRUNC) + '…' : compact;
        };

        // The matcher call's expression must be a property access whose chain
        // bottoms out at an expect(...) call.
        if (!ts.isPropertyAccessExpression(node.expression)) return null;
        const matcherName = node.expression.name.text;

        // Walk the property-access chain inward, collecting modifier prefixes
        // (e.g. .not, .resolves, .rejects) until we hit the expect(...) call.
        const modifiers: string[] = [];
        let chain: ts.Expression = node.expression.expression;
        while (ts.isPropertyAccessExpression(chain)) {
            modifiers.unshift(chain.name.text);
            chain = chain.expression;
        }

        if (
            !ts.isCallExpression(chain) ||
            !ts.isIdentifier(chain.expression) ||
            chain.expression.text !== 'expect'
        ) {
            return null;
        }

        // Subject is the first argument to expect(...).
        const subject = chain.arguments.length > 0 ? truncate(chain.arguments[0].getText()) : '';

        // First argument to the matcher (if any).
        const arg = node.arguments.length > 0 ? truncate(node.arguments[0].getText()) : '';

        const modifierPrefix = modifiers.length > 0 ? '.' + modifiers.join('.') : '';
        return `expect(${subject})${modifierPrefix}.${matcherName}(${arg})`;
    }

    private getName(symbol: ts.Symbol): string {
        const declaration = symbol.valueDeclaration || symbol.declarations?.[0];
        return declaration ? this.nameOf(declaration, symbol.getName()) : `#${symbol.getName()}`;
    }

    private nameOf(declaration: ts.Node, symbolName = ''): string {
        return `${declaration.getSourceFile().fileName}#${declarationName(declaration, symbolName)}`;
    }

    /** The qualified name of the innermost symbol a node is written in. */
    private enclosingSymbol(node: ts.Node): string | undefined {
        for (let parent = node.parent; parent; parent = parent.parent) {
            const owner = ts.isClassDeclaration(parent) || ts.isMethodDeclaration(parent) || ts.isFunctionDeclaration(parent) ? parent
                : ts.isConstructorDeclaration(parent) || ts.isAccessor(parent) ? mainDeclaration(parent)
                : ts.isArrowFunction(parent) || ts.isFunctionExpression(parent) ? functionOwner(parent)
                : undefined;
            if (owner) return toCanonical(this.nameOf(owner));
        }
        return undefined;
    }

    private getSymbolType(node: ts.Node): SymbolType {
        if (ts.isClassDeclaration(node)) return 'class';
        if (ts.isInterfaceDeclaration(node)) return 'interface';
        if (ts.isMethodDeclaration(node) || isDeclaredMethod(node)) return 'method';
        if (ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node)) return 'method';
        if (ts.isConstructorDeclaration(node) || ts.isAccessor(node)) return 'method';
        return 'function';
    }

    /**
     * An imported identifier resolves to its import alias, whose declaration is
     * the import specifier in the *calling* file. Follow it to the real
     * declaration, or the call is attributed to `<caller file>#name` and never
     * matches a node.
     */
    private resolveAlias(symbol: ts.Symbol): ts.Symbol {
        if (!(symbol.flags & ts.SymbolFlags.Alias) || !this.typeChecker) return symbol;
        const target = this.typeChecker.getAliasedSymbol(symbol);
        if (!target.declarations?.length) return symbol;
        return target;
    }

    /** Notes a file whose code a value was followed through (re-exports are not noted: see DeltaGraph.exports). */
    private passThrough(fileName: string): void {
        const file = this.program?.getSourceFile(fileName);
        if (/(^|\/)node_modules\//.test(fileName) || (file && this.program!.isSourceFileDefaultLibrary(file))) return;
        this.throughFiles.add(fileName);
    }

    /**
     * What a node runs: the callee of a call, `new Client()`, `<Card />` (`<div>` names nothing), a tagged
     * template, a decorator without arguments. `run!()` and `(run as Run)()` run `run`, as do
     * `run.call(x)` and `run.apply(x)`; `run.bind(x)` is taken as a call too, since what it returns is run later.
     */
    private calleeOf(node: ts.Node): ts.Expression | ts.JsxTagNameExpression | undefined {
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
            return ts.isIdentifier(node.tagName) && /^[a-z]/.test(node.tagName.text) ? undefined : node.tagName;
        }
        if (ts.isDecorator(node)) return ts.isCallExpression(node.expression) ? undefined : withoutWrapping(node.expression);
        if (ts.isTaggedTemplateExpression(node)) return withoutWrapping(node.tag);
        if (ts.isNewExpression(node)) return withoutWrapping(node.expression);
        if (!ts.isCallExpression(node)) return undefined;
        const callee = withoutWrapping(node.expression);
        if (ts.isPropertyAccessExpression(callee) && /^(?:bind|call|apply)$/.test(callee.name.text)) {
            const method = this.typeChecker?.getSymbolAtLocation(callee)?.declarations?.[0];
            if (!method || this.program!.isSourceFileDefaultLibrary(method.getSourceFile())) {
                const target = withoutWrapping(callee.expression);
                if (ts.isPropertyAccessExpression(target) || ts.isIdentifier(target)) return target;
            }
        }
        return callee;
    }

    private resolveCall(node: ts.Node, callee: ts.Node, sourceFile: ts.SourceFile, fromQName: string, edges: RawCodeEdge[]) {
        const found = this.typeChecker?.getSymbolAtLocation(callee);
        const symbol = found && this.resolveAlias(found);
        const callSiteLine = sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        let namesNode = false;
        if (symbol) {
            const declaration = symbol.valueDeclaration || symbol.declarations?.[0];
            if (declaration && !isLocalValue(declaration)) {
                const targetFile = declaration.getSourceFile().fileName;
                const targetQName = toCanonical(this.getName(symbol));

                edges.push({
                    from_qname: fromQName,
                    to_qname: targetQName,
                    edge_type: 'calls',
                    dynamic: false,
                    call_site_line: callSiteLine,
                    target_file_hint: targetFile
                });
                namesNode = isSymbolDeclaration(declaration);
            }
        }
        // What the name stands for is not a symbol (`const { run } = await import('./x.mjs')`,
        // `const log = makeLogger()`), but the compiler knows which function it is.
        // From the callee as written, not from the declaration the checker reduced it to:
        // `obj.run` is the property of whatever `obj` is, a conditional or a parameter included.
        const target = namesNode || !symbol || !ts.isCallExpression(node) || !ts.isExpression(callee) ? undefined
            : this.followedFunction(callee) ?? this.takenMember(symbol)?.declarations![0];
        if (target) {
            edges.push({
                from_qname: fromQName,
                to_qname: toCanonical(this.nameOf(target)),
                edge_type: 'calls',
                dynamic: false,
                call_site_line: callSiteLine,
                target_file_hint: target.getSourceFile().fileName
            });
        }
    }

    /**
     * Reading or writing `foo.size` runs the getter or setter behind it: a call.
     * Notes in `awaited` every member used of a class or interface of the project,
     * there or not: which one a name means changes with their members, while the
     * file that uses it stays as it is.
     */
    private resolveAccessorUse(node: ts.Node, sourceFile: ts.SourceFile, file: string, edges: RawCodeEdge[], awaited: Set<string>): void {
        const checker = this.typeChecker;
        if (!checker) return;
        let symbol: ts.Symbol | undefined;
        const noteMember = (name: string, owner: ts.Node) => {
            const known = symbol?.declarations?.some(d => d.parent && (ts.isClassLike(d.parent) || ts.isInterfaceDeclaration(d.parent) || ts.isParameterPropertyDeclaration(d, d.parent)) && !this.isLibraryFile(d.getSourceFile()));
            const types = known || !symbol ? this.projectTypesOf(owner) : [];
            if (!known && types.length === 0) return;
            awaited.add(memberKey(name.toLowerCase()));
            if (!symbol) awaited.add(name.toLowerCase());
            // What the type inherits decides too.
            for (const type of types) awaited.add(seenKey(type));
        };
        if (ts.isPropertyAccessExpression(node)) {
            symbol = checker.getSymbolAtLocation(node);
            noteMember(node.name.text, node.expression);
            // resolveCall has the callee of a call, `new` and a JSX tag.
            let outer: ts.Node = node;
            while (outer.parent && ts.isExpression(outer.parent) && withoutWrapping(outer.parent) === node) outer = outer.parent;
            if (outer.parent && (this.calleeOf(outer.parent) === node
                || (ts.isPropertyAccessExpression(outer.parent) && outer.parent.parent && this.calleeOf(outer.parent.parent) === node))) return;
        } else if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
            symbol = checker.getSymbolAtLocation(node.argumentExpression);
            noteMember(node.argumentExpression.text, node.expression);
        } else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && !node.dotDotDotToken) {
            const key = node.propertyName ?? node.name;
            if (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) {
                symbol = checker.getTypeAtLocation(node.parent).getProperty(key.text);
                noteMember(key.text, node.parent);
            }
        }
        else if ((ts.isShorthandPropertyAssignment(node) || ts.isPropertyAssignment(node)) && ts.isIdentifier(node.name) && isAssignmentPattern(node.parent)) {
            // `({ size } = box)`
            symbol = checker.getPropertySymbolOfDestructuringAssignment(node.name);
        }
        if (!symbol) return;
        for (const declaration of symbol.declarations ?? []) {
            const accessor = ts.isAccessor(declaration) ? mainDeclaration(declaration) : undefined;
            // The setter's declaration stands for the same symbol as the getter's.
            if (!accessor || accessor !== declaration) continue;
            const target = accessor.getSourceFile();
            if (this.isLibraryFile(target)) continue;
            edges.push({
                from_qname: this.enclosingSymbol(node) ?? file,
                to_qname: toCanonical(this.nameOf(accessor)),
                edge_type: 'calls',
                dynamic: false,
                call_site_line: sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1,
                target_file_hint: target.fileName
            });
        }
    }

    /** The names of the classes and interfaces of the project that a value is of. */
    private projectTypesOf(value: ts.Node): string[] {
        const checker = this.typeChecker!;
        const type = checker.getApparentType(checker.getNonNullableType(checker.getTypeAtLocation(value)));
        return (type.isUnionOrIntersection() ? type.types : [type])
            .filter(t => ((t.symbol?.flags ?? 0) & (ts.SymbolFlags.Class | ts.SymbolFlags.Interface)) !== 0
                && t.symbol.declarations?.some(d => !this.isLibraryFile(d.getSourceFile())) === true)
            .map(t => t.symbol.getName());
    }

    /**
     * `onClick={save}`, `setTimeout(tick)`, `{ run: handler }`: a function used as a value.
     * Whoever receives it runs it, which no call shows: a `dynamic_calls` edge from where it is handed over.
     */
    private resolveHandedOver(node: ts.Node, sourceFile: ts.SourceFile, file: string, edges: RawCodeEdge[], awaited: Set<string>): void {
        if (!this.typeChecker) return;
        let found: ts.Symbol | undefined;
        if (ts.isShorthandPropertyAssignment(node)) {
            if (isAssignmentPattern(node.parent)) return;
            found = this.typeChecker.getShorthandAssignmentValueSymbol(node);
        } else if ((ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) && isHandedOver(node)) {
            found = this.typeChecker.getSymbolAtLocation(node);
        }
        const local = found && this.resolveAlias(found);
        const symbol = (local && this.takenMember(local)) ?? local;
        const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
        if (declaration && (this.isLibraryFile(declaration.getSourceFile()) || isLocalValue(declaration))) return;
        // A constant, a class or a missing export today, a function perhaps tomorrow.
        if (symbol) awaited.add(valueKey(symbol.getName().toLowerCase()));
        if (!symbol || !declaration) return;
        if (!ts.isFunctionDeclaration(declaration) && !ts.isMethodDeclaration(declaration) && !isDeclaredMethod(declaration) && !definedFunction(declaration)) return;
        edges.push({
            from_qname: this.enclosingSymbol(node) ?? file,
            to_qname: toCanonical(this.getName(symbol)),
            edge_type: 'dynamic_calls',
            dynamic: true,
            call_site_line: sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1,
            target_file_hint: declaration.getSourceFile().fileName
        });
    }

    private isLibraryFile(file: ts.SourceFile): boolean {
        return /(^|\/)node_modules\//.test(file.fileName) || this.program!.isSourceFileDefaultLibrary(file);
    }

    /**
     * The function a name stands for, found by following the value through the
     * syntax tree rather than by its type (a union of two functions of one type
     * is reduced to one of them, so the type names a function the value may not
     * be). The steps are: a `const` to its initializer, a destructured name to
     * its property of the initializer, a call to the one value its function
     * returns, an object literal to the property, an identifier to its `const`
     * or function declaration, and `import()` / `require()` to the module's
     * export. Anything that could supply another value ends the walk with no
     * answer: a conditional, a logical operator, a `let`, a parameter, a spread
     * or computed key after the property, a default value, a function with
     * several returns.
     */
    private followedFunction(callee: ts.Expression): ts.Node | undefined {
        const raw = this.follow(callee, [], 0, new Set(), false);
        if (!raw) return undefined;
        if (ts.isFunctionDeclaration(raw)) return raw.name ? raw : undefined;
        if (ts.isMethodDeclaration(raw)) return ts.isClassLike(raw.parent) ? raw : undefined;
        if (!ts.isArrowFunction(raw) && !ts.isFunctionExpression(raw)) return undefined;
        const owner = functionOwner(raw);
        return owner && definedFunction(owner) === raw ? owner : undefined;
    }

    /**
     * The method an interface asks for that a local name was taken from: `onChange` of `({ onChange }: Props)` or of
     * `const { onChange } = props`. A call of it says what `props.onChange()` says. Not with a default value, which
     * may be what runs, nor where the types leave more than one such method.
     */
    private takenMember(symbol: ts.Symbol): ts.Symbol | undefined {
        const element = symbol.declarations?.length === 1 ? symbol.declarations[0] : undefined;
        if (!element || !ts.isBindingElement(element) || element.dotDotDotToken || element.initializer || !ts.isObjectBindingPattern(element.parent)) return undefined;
        const key = element.propertyName ?? element.name, holder = element.parent.parent;
        if (!ts.isIdentifier(key) && !ts.isStringLiteralLike(key)) return undefined;
        if (!ts.isParameter(holder)) {
            if (!ts.isVariableDeclaration(holder) || !holder.initializer || !(ts.getCombinedNodeFlags(holder) & ts.NodeFlags.Const)) return undefined;
            const from = withoutWrapping(holder.initializer);
            if (!ts.isIdentifier(from) && !ts.isPropertyAccessExpression(from) && from.kind !== ts.SyntaxKind.ThisKeyword) return undefined;
        }
        const member = this.typeChecker?.getTypeAtLocation(element.parent).getProperty(key.text), declared = member?.declarations;
        return declared?.length === 1 && isDeclaredMethod(declared[0]) && !this.isLibraryFile(declared[0].getSourceFile()) ? member : undefined;
    }

    private followDeclaration(declaration: ts.Node, path: string[], depth: number, active: Set<ts.Node>): ts.FunctionLikeDeclaration | undefined {
        if (depth > MAX_FOLLOW_DEPTH || active.has(declaration)) return undefined;
        active.add(declaration);
        try {
            if (ts.isFunctionDeclaration(declaration) || ts.isMethodDeclaration(declaration)) {
                return path.length === 0 && declaration.body ? declaration : undefined;
            }
            this.passThrough(declaration.getSourceFile().fileName);
            if (ts.isVariableDeclaration(declaration)) {
                if (!(ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) || !ts.isIdentifier(declaration.name) || !declaration.initializer) return undefined;
                // A property of an object that a variable holds may have been written anywhere:
                // only a module (`import()`, `require()`) or a frozen literal keeps its properties.
                if (path.length > 0 && !holdsFixedObject(declaration.initializer, path.length)) return undefined;
                return this.follow(declaration.initializer, path, depth + 1, active, false);
            }
            if (ts.isBindingElement(declaration)) {
                // `const { hooks } = x; hooks.run()`: a variable that holds an object, as above.
                if (path.length > 0) return undefined;
                const segments: string[] = [];
                let element: ts.Node = declaration;
                while (ts.isBindingElement(element)) {
                    const key = element.propertyName ?? element.name;
                    if (element.dotDotDotToken || element.initializer || !ts.isObjectBindingPattern(element.parent)) return undefined;
                    if (!ts.isIdentifier(key) && !ts.isStringLiteral(key)) return undefined;
                    segments.unshift(key.text);
                    element = element.parent.parent;
                }
                if (!ts.isVariableDeclaration(element)) return undefined;
                if (!(ts.getCombinedNodeFlags(element) & ts.NodeFlags.Const) || !element.initializer) return undefined;
                return this.follow(element.initializer, [...segments, ...path], depth + 1, active, false);
            }
            if (ts.isPropertyAssignment(declaration)) return this.follow(declaration.initializer, path, depth + 1, active, false);
            if (ts.isShorthandPropertyAssignment(declaration)) {
                const value = this.typeChecker?.getShorthandAssignmentValueSymbol(declaration);
                const target = value && this.resolveAlias(value).declarations;
                return target?.length === 1 ? this.followDeclaration(target[0], path, depth + 1, active) : undefined;
            }
            return undefined;
        } finally {
            active.delete(declaration);
        }
    }

    private follow(expr: ts.Expression, path: string[], depth: number, active: Set<ts.Node>, awaited: boolean): ts.FunctionLikeDeclaration | undefined {
        if (depth > MAX_FOLLOW_DEPTH || active.has(expr) || !this.typeChecker) return undefined;
        active.add(expr);
        try {
            if (ts.isParenthesizedExpression(expr) || ts.isNonNullExpression(expr) || ts.isAsExpression(expr)
                || ts.isSatisfiesExpression(expr) || ts.isTypeAssertionExpression(expr)) {
                return this.follow(expr.expression, path, depth + 1, active, awaited);
            }
            if (ts.isAwaitExpression(expr)) {
                let inner: ts.Expression = expr.expression;
                while (ts.isParenthesizedExpression(inner) || ts.isNonNullExpression(inner)) inner = inner.expression;
                if (ts.isCallExpression(inner) && inner.expression.kind === ts.SyntaxKind.ImportKeyword) {
                    return this.exportOf(this.typeChecker.getTypeAtLocation(expr).getSymbol(), path, depth, active);
                }
                return this.follow(expr.expression, path, depth + 1, active, true);
            }
            if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) return path.length === 0 ? expr : undefined;
            if (ts.isIdentifier(expr)) {
                const found = this.typeChecker.getSymbolAtLocation(expr);
                const symbol = found && this.resolveAlias(found);
                if (!symbol) return undefined;
                if (symbol.flags & ts.SymbolFlags.ValueModule) return this.exportOf(symbol, path, depth, active);
                const declarations = symbol.declarations;
                if (!declarations?.length) return undefined;
                // Overloads are several function declarations; any other name with
                // several declarations (merged, reassigned) is not one value.
                const one = declarations.length === 1 ? declarations[0] : declarations.every(ts.isFunctionDeclaration) ? declarations.find(d => (d as ts.FunctionDeclaration).body) : undefined;
                return one ? this.followDeclaration(one, path, depth + 1, active) : undefined;
            }
            if (ts.isPropertyAccessExpression(expr)) {
                if (!ts.isIdentifier(expr.name)) return undefined;
                return this.follow(expr.expression, [expr.name.text, ...path], depth + 1, active, false);
            }
            if (ts.isObjectLiteralExpression(expr)) return this.followObject(expr, path, depth, active);
            if (ts.isCallExpression(expr)) {
                if (ts.isIdentifier(expr.expression) && expr.expression.text === 'require') {
                    return this.exportOf(this.typeChecker.getTypeAtLocation(expr).getSymbol(), path, depth, active);
                }
                // Object.freeze(x) is x itself.
                if (ts.isPropertyAccessExpression(expr.expression) && expr.expression.name.text === 'freeze' && expr.arguments.length === 1
                    && ts.isIdentifier(expr.expression.expression) && expr.expression.expression.text === 'Object') {
                    return this.follow(expr.arguments[0], path, depth + 1, active, false);
                }
                const factory = this.follow(expr.expression, [], depth + 1, active, false);
                if (factory) this.passThrough(factory.getSourceFile().fileName);
                if (!factory || !factory.body || factory.asteriskToken) return undefined;
                const isAsync = !!ts.getModifiers(factory)?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword);
                if (isAsync && !awaited) return undefined;
                const returned = singleReturn(factory);
                return returned ? this.follow(returned, path, depth + 1, active, false) : undefined;
            }
            return undefined;
        } finally {
            active.delete(expr);
        }
    }

    private followObject(literal: ts.ObjectLiteralExpression, path: string[], depth: number, active: Set<ts.Node>): ts.FunctionLikeDeclaration | undefined {
        if (path.length === 0) return undefined;
        let found: ts.ObjectLiteralElementLike | undefined;
        for (const property of literal.properties) {
            // A later spread or computed key could replace the property.
            if (ts.isSpreadAssignment(property) || (property.name && ts.isComputedPropertyName(property.name))) {
                found = undefined;
                continue;
            }
            const name = property.name;
            if (name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) && name.text === path[0]) found = property;
            else if (name && !ts.isIdentifier(name) && !ts.isStringLiteral(name) && !ts.isNumericLiteral(name)) found = undefined;
        }
        if (!found) return undefined;
        return this.followDeclaration(found, path.slice(1), depth + 1, active);
    }

    private exportOf(moduleSymbol: ts.Symbol | undefined, path: string[], depth: number, active: Set<ts.Node>): ts.FunctionLikeDeclaration | undefined {
        if (!moduleSymbol || !this.typeChecker || path.length === 0) return undefined;
        const exported = this.typeChecker.getExportsOfModule(moduleSymbol).filter(s => s.name === path[0]);
        if (exported.length !== 1) return undefined;
        const symbol = this.resolveAlias(exported[0]);
        if (symbol.flags & ts.SymbolFlags.ValueModule) return this.exportOf(symbol, path.slice(1), depth + 1, active);
        return symbol.declarations?.length === 1 ? this.followDeclaration(symbol.declarations[0], path.slice(1), depth + 1, active) : undefined;
    }

    private createNode(
        node: ts.Node,
        sourceFile: ts.SourceFile,
        qname: string,
        type: SymbolType,
        filePath: string,
        commit: string,
        version: number
    ): CodeNode {
        const [first, last] = declaredRange(node);
        const { line: startLine } = sourceFile.getLineAndCharacterOfPosition(first.getStart());
        const { line: endLine } = sourceFile.getLineAndCharacterOfPosition(last.getEnd());

        let signature: string | undefined;
        let returnType: string | undefined;
        let fieldType: string | undefined;
        const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node)?.map(m => m.getText()) : undefined;

        if (this.typeChecker) {
            const fn = definedFunction(node);
            if (fn || ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node) || isDeclaredMethod(node)) {
                const nameNode = (node as ts.NamedDeclaration).name;
                const tsSymbol = nameNode && this.typeChecker.getSymbolAtLocation(nameNode);
                const tsType = tsSymbol ? this.typeChecker.getTypeOfSymbolAtLocation(tsSymbol, nameNode)
                    : this.typeChecker.getTypeAtLocation(fn ?? node);
                const signatures = tsType.getCallSignatures();
                if (signatures.length > 0) {
                    signature = this.typeChecker.signatureToString(signatures[0]);
                    returnType = this.typeChecker.typeToString(signatures[0].getReturnType());
                }
            } else if (ts.isPropertyDeclaration(node) || ts.isPropertySignature(node) || ts.isVariableDeclaration(node)) {
                const tsType = this.typeChecker.getTypeAtLocation(node);
                fieldType = this.typeChecker.typeToString(tsType);
            }
        }

        let cyclomatic = MetricsCalculator.calculateCyclomaticComplexity(node);
        if (this.typeChecker && ts.isConstructorDeclaration(node)) {
            const declared = this.typeChecker.getSignatureFromDeclaration(node);
            if (declared) signature = this.typeChecker.signatureToString(declared);
        } else if (ts.isAccessor(node)) {
            const pair = accessorPair(node);
            const type = this.typeChecker && this.typeChecker.typeToString(this.typeChecker.getTypeAtLocation(node));
            const kinds = pair.map(a => ts.isGetAccessorDeclaration(a) ? 'get' : 'set').join('/');
            if (type) signature = `${kinds} ${node.name.getText()}: ${type}`;
            if (type && ts.isGetAccessorDeclaration(node)) returnType = type;
            // The setter's paths count too: it is the same symbol.
            for (const other of pair) if (other !== node) cyclomatic += MetricsCalculator.calculateCyclomaticComplexity(other) - 1;
        }

        const docstring = this.extractDocstring(node, sourceFile);

        return {
            qualified_name: qname,
            symbol_type: type,
            language: 'typescript',
            file_path: filePath,
            start_line: startLine + 1,
            end_line: endLine + 1,
            visibility: this.getVisibility(node),
            is_generated: false,
            last_updated_commit: commit,
            version: version,
            loc: endLine - startLine + 1,
            cyclomatic,
            signature,
            return_type: returnType,
            field_type: fieldType,
            modifiers,
            docstring
        };
    }

    /**
     * Extracts the leading JSDoc comment or line-comment block for a node, if any.
     * Captured as "intent" for the knowledge base (P1).
     */
    private extractDocstring(node: ts.Node, sourceFile: ts.SourceFile): string | undefined {
        // Try TypeScript JSDoc first
        const jsdocComments = ts.getJSDocCommentsAndTags(node) as ts.JSDoc[];
        if (jsdocComments.length > 0) {
            const jsdoc = jsdocComments[0];
            if (ts.isJSDoc(jsdoc) && jsdoc.comment) {
                const comment = typeof jsdoc.comment === 'string'
                    ? jsdoc.comment
                    : jsdoc.comment.map((n: ts.Node) => n.getText(sourceFile)).join('');
                if (comment.trim()) return comment.trim();
            }
            // Fallback: get the raw JSDoc text
            const raw = jsdoc.getText(sourceFile).replace(/^\/\*\*|\*\/$|^\s*\*\s?/gm, '').trim();
            if (raw) return raw;
        }

        // Fall back to leading line comments
        const fullStart = node.getFullStart();
        const nodeStart = node.getStart(sourceFile);
        const leadingText = sourceFile.getFullText().slice(fullStart, nodeStart);
        const lineComments = leadingText.match(/\/\/[^\n]*/g);
        if (lineComments) {
            const text = lineComments.map(l => l.replace(/^\/\/\s?/, '').trim()).filter(Boolean).join('\n');
            if (text) return text;
        }

        return undefined;
    }

    private getVisibility(node: ts.Node): Visibility {
        const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
        if (modifiers) {
            if (modifiers.some(m => m.kind === ts.SyntaxKind.PrivateKeyword)) return 'private';
            if (modifiers.some(m => m.kind === ts.SyntaxKind.ProtectedKeyword)) return 'protected';
        }
        return 'public';
    }

    private calculateChecksum(content: string): string {
        return calculateChecksum(content);
    }
}

