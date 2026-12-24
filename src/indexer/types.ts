/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import { CodeNode, CodeEdge, SymbolType, EdgeType, Visibility } from '../types';
import Parser from 'tree-sitter';

export type ChangeType = 'ADD' | 'MODIFY' | 'DELETE';

export interface FileChangeEvent {
    event: ChangeType;
    file_path: string;
    commit: string;
}

/**
 * Represents an edge before it is resolved to database IDs.
 */
export interface RawCodeEdge {
    from_qname: string;
    to_qname: string;
    edge_type: EdgeType;
    dynamic: boolean;
    call_site_line?: number;
    target_file_hint?: string;
    /**
     * A bare call written as a member of the caller's own type (`Owner.name`,
     * where `foo()` can mean `this.foo()`). When the type and its bases have
     * no such member, the call names this top-level function or class
     * instead: Kotlin `configure()` and `Client()`, a C++ free function.
     */
    free_fallback?: string;
    /** What the called name was imported as, where an import names a function or class and its package (Kotlin `import p.help as h`, PHP `use function P\help`). */
    imported_from?: ImportedName;
    /** The call creates an object (`new Client()`): the target is a class, written as its name is in the source.
     * A list names the packages whose classes the file sees without a qualifier (Java). */
    constructs?: true | string[];
    /** An attribute that is read or written where only a Python property is a call. */
    only_property?: boolean;
    /** The call is on a local variable of unknown type (Python): its name must not be taken for a module or a module variable. */
    local_receiver?: boolean;
    /** The call may go through a Python module variable: of these files for `v.run()`; empty for `m.v.run()`, where `m` names the file. */
    module_var?: string[];
    /** Python `from m import a, b`: the names a `depends_on` edge to `m` (or to a module of it) takes; `*` for a wildcard. */
    imported_names?: string[];
}

/**
 * P7: A captured test specification — an it()/test() block, its expect()
 * assertions, and the symbol it verifies. Gives agents behavioral contracts.
 */
export interface TestSpec {
    testQname: string;
    title: string;
    targetQname?: string;
    assertions: string[];
    filePath: string;
    startLine: number;
}

export interface DeltaGraph {
    nodes: CodeNode[];
    edges: RawCodeEdge[];
    testSpecs?: TestSpec[];  // P7
    /**
     * Lowercase words of the file's import statements that may name a file of
     * the project, found or not; in TypeScript and JavaScript, where the path
     * is known, its importPathKey(). When a file of that name appears, the imports
     * of this one are resolved again.
     */
    importWords?: string[];
    /**
     * Python module-level variables whose type is provable from the file alone
     * (see pythonModuleVars): `svc = Service()`, `svc: Service = ...`, `svc = make()`.
     */
    moduleVars?: Record<string, ModuleVar>;
    /**
     * Other project files (importPathKey() form) whose code a value was
     * followed through: the factory whose result was called, the constant a
     * value was read from. A change of one of them can move an edge of this
     * file, though this file is unchanged.
     */
    resolvedThrough?: string[];
    /**
     * TypeScript and JavaScript: every name this file exports and where it
     * comes from (`run = here`, `run = run from './x'`), one line each. When
     * they change, whoever imports the file, directly or through other files
     * that pass names on, may have to be resolved again.
     */
    exports?: string[];
    /** TypeScript and JavaScript: each member of the file's classes and interfaces (`box.size`), with a hash of its declaration without bodies. */
    members?: Record<string, string>;
    /** Python: for each class (`app`, lowercase) the attributes it sets (`self.db = Database()`, `db: Database`), with the class each is of as written, or null where that is not known. One that is only ever `None` is left out. */
    attributes?: Record<string, Record<string, string | null>>;
    /** Java, Kotlin and PHP: the packages (namespaces) the file declares; an empty name for none. */
    packages?: string[];
    /**
     * Names (lowercase) that this file takes from a module that does not export
     * them, and that no edge stands for. When one appears, the file is resolved again.
     * Also valueKey() and memberKey() of names it uses.
     */
    awaitedNames?: string[];
}

/** The key for a name that a file uses as a value, and that may come to be a function. */
export const valueKey = (name: string): string => `value/${name}`;
/** The key for a member that a file uses of some class or interface of the project. */
export const memberKey = (name: string): string => `member/${name}`;

/** What a module variable is: the result of calling `call` (a class or a function with a return annotation), or declared `type`. */
export interface ModuleVar {
    call?: string;
    type?: string;
    /** Where `call` is a function of the same file without a return annotation: the classes it creates in its `return`s, sorted. */
    returns?: string[];
}

/**
 * Interface for language-specific parsers.
 */
export interface CodeParser {
    supports(filePath: string): boolean;
    parse(filePath: string, commit: string, version: number): Promise<DeltaGraph>;
}

/**
 * Interface for language-specific logic used by TreeSitterParser.
 */
export interface LanguageProvider {
    extensions: string[];
    languageName: string;
    getLanguage(): any;
    getQuery(): string;
    mapCaptureToSymbolType(captureName: string): SymbolType;
    resolveImport?(node: Parser.SyntaxNode, filePath: string, edges: RawCodeEdge[], captureName?: string, absFilePath?: string, version?: number): void;
    getDecisionPoints(): string[];
    normalizeDocstring?: (raw: string) => string;
    extractTestSpecs?: (root: Parser.SyntaxNode, filePath: string, fileQname: string) => TestSpec[];
    /**
     * Rewrites source text before it is parsed, keeping every character's
     * offset (replace, never insert or delete). C/C++ blank out export macros
     * the grammar cannot read: `class LEVELDB_EXPORT Iterator {`.
     */
    preprocessSource?: (source: string) => string;
    ownerTypeName?: (defNode: Parser.SyntaxNode) => string | undefined;
    receiverName?: (defNode: Parser.SyntaxNode) => string | undefined;
    implicitMemberCalls?: boolean;
    /** The type a `new` expression creates, when it is not simply the one written; undefined when that is not known. */
    createdType?: (expression: Parser.SyntaxNode, written: Parser.SyntaxNode | undefined, absFilePath: string) => string | { type: string; packages: string[] } | undefined;
    visibilityOf?: (defNode: Parser.SyntaxNode, name: string, modifiers: readonly string[]) => Visibility | undefined;
    /** The functions and classes a file imports by name, by the name it calls them (lowercase in PHP). */
    importedNames?: (root: Parser.SyntaxNode) => Map<string, ImportedName>;
}

/** A symbol as an import writes it: its own name, and the segments of its package. */
export interface ImportedName { name: string; package: string[] }

/**
 * The key for a name that was looked up to resolve a file's references, whether it was found or not:
 * a symbol's name as findNodesBySymbolName takes it (`helper`, `Client`, `Client.run`), or `.run`
 * for a member that the type itself does not define, so that any base may.
 */
export const seenKey = (name: string): string => `seen/${name.toLowerCase()}`;
/** Notes in `unresolved_refs` that a class has a base outside the project; followed by its qualified name. */
export const EXTERNAL_BASE = 'extbase/';
export const externalBaseKey = (qname: string): string => `${EXTERNAL_BASE}${qname}`;
