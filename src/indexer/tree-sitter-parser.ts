/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import Parser from 'tree-sitter';
import { CodeParser, DeltaGraph, ImportedName, RawCodeEdge, LanguageProvider, ModuleVar, TestSpec } from './types';
import { CodeNode, SymbolType, Visibility } from '../types';
import * as fs from 'fs';
import * as path from 'path';
import { calculateChecksum } from '../utils/checksum';
import { splitTopLevel, withoutNone } from './optional-type';
import { LanguageRegistry } from './language-registry';
import { toCanonical } from '../utils/paths';
import { fileStamp } from '../utils/file-stamp';
import { isConstructorName } from '../utils/symbol-names';
import { MetricsCalculator } from './metrics-calculator';
import { includePathText, resolveQuotedInclude } from './languages/c-include';

/**
 * AST node types that wrap a callee name when the call goes through a receiver
 * or qualifier. Most queries capture only the member name of a receiver call
 * (Kotlin's sits in a `navigation_suffix`, see memberContainer), and the
 * generic fallback grabs the first identifier of a member access — the
 * receiver. A name captured in one of these contexts is a method/member call,
 * so it must never be resolved to a same-named free function defined in the
 * same file (P8-2 precision).
 */
const RECEIVER_CONTEXT_TYPES = new Set([
    'selector_expression',      // Go
    'member_access_expression', // C#
    'navigation_expression',    // Kotlin
    'attribute',                // Python / GDScript
    'field_expression',         // Rust / C / C++
    'member_expression',        // JavaScript / TypeScript
    'member_call_expression',   // PHP `$c->run()`
    'nullsafe_member_call_expression', // PHP `$c?->run()`
    'scoped_call_expression'    // PHP `Util::format()`, `parent::setup()`
]);

/**
 * The member expression around a callee name. Kotlin nests the name one level
 * deeper: `navigation_expression(receiver, navigation_suffix(. name))`.
 */
function memberContainer(nameNode: Parser.SyntaxNode | undefined): Parser.SyntaxNode | null | undefined {
    const parent = nameNode?.parent;
    return parent?.type === 'navigation_suffix' ? parent.parent : parent;
}

/**
 * True when the captured callee name sits inside a receiver-qualified call.
 * Java uses a single `method_invocation` node type for both free and receiver
 * calls, so it needs a field check instead of a parent-type check.
 */
export function isReceiverQualifiedCall(nameNode: Parser.SyntaxNode | undefined): boolean {
    const parent = memberContainer(nameNode);
    if (!parent) return false;
    if (RECEIVER_CONTEXT_TYPES.has(parent.type)) return true;
    return parent.type === 'method_invocation' && parent.childForFieldName('object') !== null;
}

/** Receivers that name the caller's own type. */
const SELF_RECEIVERS = new Set(['self', 'this', 'cls', 'Self', '$this']);

/**
 * True when a call's receiver names the caller's base type: PHP `parent::`,
 * C# `base.`. Checked on the node, since `parent` and `base` are ordinary
 * variable names elsewhere.
 */
function isSuperReceiver(nameNode: Parser.SyntaxNode | undefined): boolean {
    // C# captures the whole `base.Setup`, whose `base` is not a named node.
    const container = nameNode?.type === 'member_access_expression' ? nameNode : memberContainer(nameNode);
    const receiver = container?.children[0];
    return !!receiver && ((receiver.type === 'relative_scope' && receiver.text === 'parent') || receiver.type === 'base');
}

/** PHP `static::make()` names the caller's own type, like `self::`. */
function isStaticSelfReceiver(nameNode: Parser.SyntaxNode | undefined): boolean {
    const receiver = memberContainer(nameNode)?.namedChildren[0];
    return receiver?.type === 'relative_scope' && receiver.text === 'static';
}

/** Strips trailing generic type arguments (e.g. C# `Find<User>`, C++ `make<int>`, Rust `helper::<i32>`). */
function stripTrailingTypeArgs(text: string): string {
    if (!text.endsWith('>')) return text;
    let depth = 0;
    for (let i = text.length - 1; i >= 0; i--) {
        if (text[i] === '>') depth++;
        else if (text[i] === '<' && --depth === 0) return text.slice(0, i).replace(/::$/, '');
    }
    return text;
}

/**
 * Splits a captured callee into its qualifier and name. Go and Rust capture the
 * whole callee (`util.Format`, `util::log`); other languages capture only the
 * name, and the qualifier is the receiver that precedes it in the enclosing
 * member expression. Kotlin captures the receiver itself, which is left bare.
 */
export function splitCallee(text: string, nameNode: Parser.SyntaxNode | undefined): { qualifier?: string; name: string } {
    const clean = stripTrailingTypeArgs(text);
    const qualified = /^(.+)(?:\.|::|->)((?:(?!->)[^.:])+)$/s.exec(clean);
    if (qualified) return { qualifier: qualified[1], name: qualified[2] };
    if (nameNode && isReceiverQualifiedCall(nameNode)) {
        const receiver = memberContainer(nameNode)!.namedChildren[0];
        if (receiver && receiver.id !== nameNode.id && receiver.endIndex <= nameNode.startIndex) {
            return { qualifier: receiver.text, name: clean };
        }
    }
    return { name: clean };
}

/**
 * The declared types of a definition's parameters, by parameter name, for the
 * parameters whose type is a plain named type: `c *client.Client` (Go),
 * `Client c` (Java, C#), `c: Client` (Python, Kotlin), `c: &Client` (Rust).
 * A call through such a parameter, `c.configure()`, is a call on that type.
 */
export function parameterTypes(defNode: Parser.SyntaxNode): Map<string, string> {
    const types = new Map<string, string>();
    const bounds = typeParameterBounds(defNode);
    // Go writes a generic type's arguments in brackets: `s *Stack[int]` is a Stack.
    // Elsewhere brackets mean a collection (Python `List[X]`), which is not typed here.
    const isGo = defNode.childForFieldName('parameters')?.namedChildren.some(c => c.type === 'parameter_declaration') ?? false;
    for (const [name, raw] of parameterRawTypes(defNode)) {
        const typeName = defNode.type === 'function_definition' && defNode.childForFieldName('name')?.type === 'identifier' ? pythonType(raw) : namedType(isGo ? raw.replace(/^(\*?\w+(?:\.\w+)?)\[.*\]$/s, '$1') : raw);
        // `r: &R` with `R: Repo`: a type parameter is typed by its bound.
        if (typeName) types.set(name, bounds.get(typeName) ?? typeName);
    }
    return types;
}

/** Each parameter's declared type, as written: `rs: list[Repo]` → `list[Repo]`. */
export function parameterRawTypes(defNode: Parser.SyntaxNode): Map<string, string> {
    const types = new Map<string, string>();
    const params = defNode.childForFieldName('parameters')
        ?? defNode.namedChildren.find(c => c.type === 'function_value_parameters')
        ?? cFunctionDeclarator(defNode)?.childForFieldName('parameters');
    if (!params) return types;
    for (const param of params.namedChildren) {
        const typeNode = param.childForFieldName('type') ?? param.namedChildren.find(c => c.type.includes('type'));
        if (!typeNode) continue;
        const nameNode = param.childForFieldName('name') ?? param.childForFieldName('pattern')
            ?? declaredName(param.childForFieldName('declarator'))
            ?? param.namedChildren.find(c => c.id !== typeNode.id && c.type.includes('identifier'));
        if (nameNode) types.set(nameNode.text, typeNode.text);
    }
    return types;
}

/**
 * The name a C/C++ declarator declares: `c`, `*r`, `&c`, `c = Client()`.
 * A function declarator declares no variable.
 */
function declaredName(declarator: Parser.SyntaxNode | null | undefined): Parser.SyntaxNode | undefined {
    for (let d = declarator; d; ) {
        if (d.type === 'identifier' || d.type === 'field_identifier') return d;
        if (!['pointer_declarator', 'reference_declarator', 'init_declarator'].includes(d.type)) return undefined;
        d = d.childForFieldName('declarator') ?? d.namedChildren.find(c => c.type.endsWith('declarator') || /identifier$/.test(c.type));
    }
    return undefined;
}

/** A C/C++ function definition's `function_declarator`, under any `*` / `&` wrappers. */
function cFunctionDeclarator(defNode: Parser.SyntaxNode): Parser.SyntaxNode | undefined {
    if (defNode.type !== 'function_definition') return undefined;
    let d = defNode.childForFieldName('declarator');
    while (d && d.type !== 'function_declarator') {
        d = d.childForFieldName('declarator') ?? d.namedChildren.find(c => c.type.endsWith('declarator')) ?? null;
    }
    return d ?? undefined;
}

/** A C/C++ declaration's declarators: `Client a, *b = &a;` → [a, b]. */
function declarators(declaration: Parser.SyntaxNode): Parser.SyntaxNode[] {
    return declaration.children.filter((c, i) => declaration.fieldNameForChild(i) === 'declarator');
}

/** A C++ type as written, with `auto` taken as unknown. */
function cppDeclaredType(typeNode: Parser.SyntaxNode | null | undefined): string | undefined {
    return typeNode && typeNode.type !== 'placeholder_type_specifier' ? typeNode.text : undefined;
}

/**
 * Type parameters and their first bound: `<R: Repo>` and `where R: Repo`
 * (Rust), `<R extends Repo>` (Java), `[R Repo]` (Go).
 */
export function typeParameterBounds(defNode: Parser.SyntaxNode): Map<string, string> {
    const bounds = new Map<string, string>();
    const lists = defNode.namedChildren.filter(c => ['type_parameters', 'type_parameter_list', 'where_clause'].includes(c.type));
    // C# `where R : IRepo` clauses sit directly on the declaration.
    const entries = [...lists.flatMap(l => l.namedChildren), ...defNode.namedChildren.filter(c => c.type === 'type_parameter_constraints_clause')];
    {
        for (const p of entries) {
            // Rust trait_bounds, Java type_bound, Go type_constraint, C# type_parameter_constraint, Kotlin user_type
            const boundNode = p.namedChildren.find(c => ['trait_bounds', 'type_bound', 'type_constraint', 'type_parameter_constraint', 'user_type'].includes(c.type));
            const bound = boundNode?.namedChildren[0] && namedType(boundNode.namedChildren[0].text);
            if (!bound) continue;
            for (const name of p.namedChildren.filter(c => c.id !== boundNode!.id && /identifier$/.test(c.type))) {
                if (!bounds.has(name.text)) bounds.set(name.text, bound);
            }
        }
    }
    return bounds;
}

/**
 * The element type of a collection type, for a loop over it: `list[Repo]`,
 * `List<Client>`, `Vec<Client>`, `&[Client]`, `[]*client.Client`, and a
 * Go map's value type `map[string]*Client`.
 */
export function elementType(raw: string): string | undefined {
    const t = withoutNone(raw).replace(/^&\s*(?:'\w+\s+)?(?:mut\s+)?/, '');
    const goMap = /^map\[[^\]]*\]\s*(.+)$/s.exec(t);
    if (goMap) return namedType(goMap[1]);
    const goSlice = /^\[\d*\]\s*(.+)$/s.exec(t);
    if (goSlice) return namedType(goSlice[1]);
    const rustSlice = /^\[([^;\]]+)(?:;[^\]]*)?\]$/s.exec(t);
    if (rustSlice) return namedType(rustSlice[1]);
    const generic = /^(?:[\w.]+(?:\.|::))?(?:list|List|set|Set|frozenset|FrozenSet|Sequence|MutableSequence|Iterable|Iterator|Collection|Vec|VecDeque|HashSet|BTreeSet|ArrayList|LinkedList|Deque|tuple|Tuple|IEnumerable|IList|ICollection|IReadOnlyList|MutableList|Array|vector|deque|unordered_set|multiset|array|span|initializer_list)\s*[\[<]\s*([^,\]>]+)/s.exec(t);
    return generic ? namedType(generic[1].trim()) : undefined;
}

/** The type of a map's values: `dict[str, Repo]`, `Map<String, Client>`, `Dictionary<int, Client>`. */
export function mapValueType(raw: string): string | undefined {
    const t = withoutNone(raw).replace(/^&\s*(?:'\w+\s+)?(?:mut\s+)?/, '');
    const map = /^(?:[\w.]+(?:\.|::))?(?:dict|Dict|defaultdict|DefaultDict|OrderedDict|Mapping|MutableMapping|Map|MutableMap|HashMap|LinkedHashMap|TreeMap|SortedMap|ConcurrentHashMap|ConcurrentMap|BTreeMap|Dictionary|IDictionary|IReadOnlyDictionary|ConcurrentDictionary|SortedDictionary)\s*[\[<](.+)[\]>]$/s.exec(t);
    const args = map ? splitTopLevel(map[1], ',') : [];
    return args.length === 2 ? pythonType(args[1]) : undefined;
}

const OWN_SCOPE = new Set(['function_definition', 'class_definition', 'function_item']);
/**
 * The nodes of these types that belong to a definition itself, not to a function or class
 * inside it (Python, Rust): `c` there is another variable. One that the inner function
 * declares `nonlocal` is the outer one.
 */
function ownNodes(defNode: Parser.SyntaxNode, types: string[]): Parser.SyntaxNode[] {
    const nodes = defNode.descendantsOfType(types);
    if (!OWN_SCOPE.has(defNode.type)) return nodes;
    return nodes.filter(n => {
        const name = n.childForFieldName('left')?.text;
        let reaches = false; // from the function that assigns, by its `nonlocal`, to the next one outwards that has the name
        for (let p = n.parent; p && p.id !== defNode.id; p = p.parent) {
            if (!OWN_SCOPE.has(p.type)) continue;
            const own = (types: string[]) => p!.descendantsOfType(types).filter(d => {
                let q = d.parent;
                while (q && !OWN_SCOPE.has(q.type)) q = q.parent;
                return q?.id === p!.id;
            });
            if (own(['nonlocal_statement']).some(s => s.namedChildren.some(c => c.text === name))) { reaches = true; continue; }
            if (!reaches) return false;
            // A function between: it ends here if the name is its own.
            if (p.type === 'class_definition') continue;
            if (own(['assignment', 'for_statement']).some(a => a.childForFieldName('left')?.text === name)
                || p.childForFieldName('parameters')?.descendantsOfType('identifier').some(i => i.text === name)) return false;
        }
        return true;
    });
}

/** Languages whose files say which package their symbols are in. */
const PACKAGE_LANGUAGES = new Set(['java', 'kotlin', 'php']);

/** `package a.b` as `a.b`, `namespace A\B` as `A.B`; an empty name when the file declares none. */
function declaredPackages(root: Parser.SyntaxNode): string[] {
    const names = root.namedChildren
        .filter(n => n.type === 'package_declaration' || n.type === 'package_header' || n.type === 'namespace_definition')
        .map(n => n.namedChildren.find(c => /identifier$|^namespace_name$/.test(c.type))?.text.replace(/[\s`]/g, '').replace(/\\/g, '.') ?? '');
    return names.length > 0 ? [...new Set(names)] : [''];
}

/** Computes something about a node once: walking the tree is what parsing a Python file spends its time on. */
function perNode<T>(compute: (node: Parser.SyntaxNode) => T): (node: Parser.SyntaxNode) => T {
    const known = new Map<number, T>();
    return node => {
        let value = known.get(node.id);
        if (value === undefined) known.set(node.id, value = compute(node));
        return value;
    };
}

type FieldRawType = (access: Parser.SyntaxNode) => string | undefined;

/**
 * What the loops of a definition yield, over a parameter, a local collection, or a field of the
 * caller's own type. Python: also over `xs.values()`, `sorted(xs)` and the like.
 */
function loopsOf(defNode: Parser.SyntaxNode, fieldRawType?: FieldRawType) {
    const paramRaw = parameterRawTypes(defNode);
    const localRaw = localRawTypes(defNode);
    const rawOf = (n: Parser.SyntaxNode | null | undefined) => !n ? undefined : /identifier$/.test(n.type) ? paramRaw.get(n.text) ?? localRaw.get(n.text) : fieldRawType?.(n);
    const argumentsOf = (call: Parser.SyntaxNode) => call.childForFieldName('arguments')?.namedChildren ?? [];
    /** The value type of the map in `m.values()` / `m.items()`. */
    const valuesOf = (call: Parser.SyntaxNode, method: string) => {
        const fn = call.childForFieldName('function');
        if (fn?.type !== 'attribute' || fn.childForFieldName('attribute')?.text !== method || argumentsOf(call).length > 0) return undefined;
        const raw = rawOf(fn.childForFieldName('object'));
        return raw ? mapValueType(raw) : undefined;
    };
    const elementOf = (iterable: Parser.SyntaxNode | null | undefined): string | undefined => {
        if (!iterable) return undefined;
        if (iterable.type === 'reference_expression') return elementOf(iterable.childForFieldName('value') ?? iterable.namedChildren[0]); // Rust `&xs`
        if (iterable.type === 'call') { // Python
            return /^(?:sorted|reversed|list|tuple|set|iter)$/.test(iterable.childForFieldName('function')?.text ?? '')
                ? elementOf(argumentsOf(iterable)[0]) : valuesOf(iterable, 'values');
        }
        const raw = rawOf(iterable);
        return raw ? elementType(raw) : undefined;
    };
    /** Python `for x in xs`, `for i, x in enumerate(xs)`, `for k, x in m.items()`: x and its type. */
    const variableOf = (left: Parser.SyntaxNode | null, right: Parser.SyntaxNode | null): { name: Parser.SyntaxNode; type: string | undefined } | undefined => {
        if (left?.type === 'identifier') return { name: left, type: elementOf(right) };
        if (left?.type !== 'pattern_list' || left.namedChildren.length !== 2 || right?.type !== 'call') return undefined;
        const type = right.childForFieldName('function')?.text === 'enumerate' ? elementOf(argumentsOf(right)[0]) : valuesOf(right, 'items');
        return { name: left.namedChildren[1], type };
    };
    return { elementOf, variableOf };
}

/**
 * Local variables typed by how they are assigned in a definition's body:
 * `c = Client()` (Python), `Client c = new Client()` / `var c = new Client()`
 * (Java, C#), `c := &client.Client{}` (Go), `let c: Client` / `let c =
 * Client::new()` (Rust), `val c = Client()` (Kotlin). A name assigned two
 * different types is left out: which one a call sees is unknown.
 */
export function localTypes(defNode: Parser.SyntaxNode, fieldRawType?: FieldRawType): Map<string, string> {
    const { bind, declare, result } = typeBindings();
    const params = parameterTypes(defNode);
    const { elementOf, variableOf } = loopsOf(defNode, fieldRawType);
    for (const n of ownNodes(defNode, LOCAL_DECLARATIONS)) {
        switch (n.type) {
            case 'assignment': // Python
                declare(n.childForFieldName('left'), pythonType(n.childForFieldName('type')?.text ?? ''));
                bind(n.childForFieldName('left'), valueType(n.childForFieldName('right'), params));
                break;
            case 'named_expression': // Python `if (c := make()):`
                bind(n.childForFieldName('name'), valueType(n.childForFieldName('value'), params));
                break;
            case 'assignment_expression': // PHP `$c = new Client()`, C#, C++
                bind(n.childForFieldName('left'), valueType(n.childForFieldName('right')));
                break;
            case 'local_variable_declaration': // Java
            case 'variable_declaration': { // C#
                const typeNode = n.childForFieldName('type') ?? n.namedChildren[0];
                const declared = typeNode && !['var', 'implicit_type'].includes(typeNode.type) && typeNode.text !== 'var'
                    ? namedType(typeNode.text) : undefined;
                for (const d of n.namedChildren.filter(c => c.type === 'variable_declarator')) {
                    const value = d.childForFieldName('value') ?? (d.namedChildren.length > 1 ? d.namedChildren[d.namedChildren.length - 1] : null);
                    bind(d.childForFieldName('name') ?? d.namedChildren[0], declared ?? valueType(value));
                }
                break;
            }
            case 'short_var_declaration': { // Go
                const left = n.childForFieldName('left')?.namedChildren ?? [];
                const right = n.childForFieldName('right')?.namedChildren ?? [];
                left.forEach((l, i) => bind(l, valueType(right[i])));
                break;
            }
            case 'let_declaration': { // Rust
                const t = n.childForFieldName('type');
                bind(n.childForFieldName('pattern'), t ? namedType(t.text) : valueType(n.childForFieldName('value')));
                break;
            }
            // Loop variables over a parameter of a collection type.
            case 'for_statement': {
                const range = n.namedChildren.find(c => c.type === 'range_clause'); // Go
                const kotlinVar = n.namedChildren.find(c => c.type === 'variable_declaration');
                if (range) {
                    // `for _, v := range xs`: the second variable is the element (or map value).
                    const vars = range.childForFieldName('left')?.namedChildren ?? [];
                    if (vars.length === 2) bind(vars[1], elementOf(range.childForFieldName('right')));
                } else if (kotlinVar) { // Kotlin `for (c in cs)` / `for (c: Client in cs)`
                    const declared = kotlinVar.namedChildren.find(c => c.type === 'user_type');
                    bind(kotlinVar.namedChildren.find(c => c.type === 'simple_identifier'),
                        declared ? namedType(declared.text) : elementOf(kotlinVar.nextNamedSibling));
                } else { // Python
                    const loop = variableOf(n.childForFieldName('left'), n.childForFieldName('right'));
                    bind(loop?.name, loop?.type);
                }
                break;
            }
            case 'enhanced_for_statement': // Java `for (Client c : cs)`
                bind(n.childForFieldName('name'), namedType(n.childForFieldName('type')?.text ?? ''));
                break;
            case 'declaration': { // C, C++ `Client c;`, `Repo* r = make();`, `auto c = new Client();`
                const declared = namedType(cppDeclaredType(n.childForFieldName('type')) ?? '');
                for (const d of declarators(n)) {
                    const value = d.type === 'init_declarator' ? d.childForFieldName('value') : undefined;
                    bind(declaredName(d), declared ?? valueType(value));
                }
                break;
            }
            case 'for_range_loop': { // C++ `for (const auto& c : cs)`
                const declared = namedType(cppDeclaredType(n.childForFieldName('type')) ?? '');
                bind(declaredName(n.childForFieldName('declarator')), declared ?? elementOf(n.childForFieldName('right')));
                break;
            }
            case 'foreach_statement': { // C# `foreach (var c in cs)` / `foreach (Client c in cs)`
                const typeNode = n.childForFieldName('type');
                const declared = typeNode && typeNode.type !== 'implicit_type' ? namedType(typeNode.text) : undefined;
                bind(n.childForFieldName('left'), declared ?? elementOf(n.childForFieldName('right')));
                break;
            }
            case 'for_expression': // Rust `for c in cs`
                bind(n.childForFieldName('pattern'), elementOf(n.childForFieldName('value')));
                break;
            case 'property_declaration': { // Kotlin
                const v = n.namedChildren.find(c => c.type === 'variable_declaration');
                const declared = v?.namedChildren.find(c => c.type === 'user_type');
                const value = n.namedChildren[n.namedChildren.length - 1];
                bind(v?.namedChildren.find(c => c.type === 'simple_identifier'), declared ? namedType(declared.text) : valueType(value));
                break;
            }
        }
    }
    return result();
}

/**
 * Collects name → type bindings. A name bound to two different types is
 * dropped: which one a call sees is unknown.
 */
function typeBindings() {
    const types = new Map<string, string | null>();
    const declared = new Map<string, string>();
    const bind = (nameNode: Parser.SyntaxNode | null | undefined, typeName: string | undefined) => {
        if (!nameNode || !typeName || !/identifier$|^variable_name$|^name$/.test(nameNode.type)) return;
        const prior = types.get(nameNode.text);
        types.set(nameNode.text, prior === undefined || prior === typeName ? typeName : null);
    };
    /** `c: Client = make()`: what is written counts, whatever is assigned. */
    const declare = (nameNode: Parser.SyntaxNode | null | undefined, typeName: string | undefined) => {
        if (nameNode?.type === 'identifier' && typeName) declared.set(nameNode.text, typeName);
    };
    const result = () => new Map([...[...types].filter((e): e is [string, string] => e[1] !== null), ...declared]);
    return { bind, declare, result };
}

/**
 * Members typed by their declaration or assignment in the type's body:
 * `self.client = Client()` (Python), `private Client client;` (Java, C#),
 * struct fields `c *client.Client` / `c: Client` (Go, Rust), Kotlin properties.
 */
export function memberTypes(typeNodes: Parser.SyntaxNode[]): Map<string, string> {
    const { bind, declare, result } = typeBindings();
    for (const t of typeNodes) {
        for (const n of t.descendantsOfType(['assignment', 'assignment_expression', 'field_declaration', 'property_declaration', 'property_promotion_parameter', 'class_parameter'])) {
            if (n.type === 'assignment_expression') { // PHP `$this->client = new Client()`
                const left = n.childForFieldName('left');
                if (left?.type === 'member_access_expression' && left.childForFieldName('object')?.text === '$this') {
                    bind(left.childForFieldName('name'), valueType(n.childForFieldName('right')));
                }
            } else if (n.type === 'class_parameter') { // Kotlin `class Main(private val repo: Repo)`
                if (n.namedChildren.some(c => c.type === 'binding_pattern_kind')) {
                    const declared = n.namedChildren.find(c => c.type === 'user_type');
                    bind(n.namedChildren.find(c => c.type === 'simple_identifier'), declared && namedType(declared.text));
                }
            } else if (n.type === 'property_promotion_parameter') { // PHP `__construct(private Repo $repo)`
                bind(phpPropertyName(n.childForFieldName('name')), namedType(n.childForFieldName('type')?.text ?? ''));
            } else if (n.type === 'property_declaration' && n.namedChildren.some(c => c.type === 'property_element')) { // PHP
                const typeName = namedType(n.childForFieldName('type')?.text ?? '');
                for (const e of n.namedChildren.filter(c => c.type === 'property_element')) {
                    const value = e.childForFieldName('default_value') ?? e.namedChildren[1];
                    bind(phpPropertyName(e.childForFieldName('name') ?? e.namedChildren[0]), typeName ?? valueType(value));
                }
            } else if (n.type === 'assignment') {
                const attribute = pythonAttribute(n, t);
                if (attribute) {
                    // `self.repo = repo` with `repo: Repo` a parameter of the enclosing method (constructor injection).
                    declare(attribute.name, pythonType(n.childForFieldName('type')?.text ?? ''));
                    bind(attribute.name, valueType(n.childForFieldName('right'), attribute.method ? parameterTypes(attribute.method) : new Map()));
                }
            } else if (n.type === 'field_declaration') {
                const names = n.namedChildren.filter(c => c.type === 'field_identifier'); // Go, Rust, C++
                const cppNames = declarators(n).map(declaredName).filter((d): d is Parser.SyntaxNode => !!d && d.type === 'field_identifier');
                if (names.length === 0 && cppNames.length > 0) { // C++ `Repo* repo_;`
                    const typeName = namedType(n.childForFieldName('type')?.text ?? '');
                    for (const name of cppNames) bind(name, typeName);
                } else if (names.length > 0) {
                    const typeName = namedType(n.childForFieldName('type')?.text ?? '');
                    for (const name of names) bind(name, typeName);
                } else { // Java, C#
                    const typeNode = n.childForFieldName('type') ?? n.namedChildren.find(c => c.type === 'variable_declaration')?.namedChildren[0];
                    for (const d of n.descendantsOfType('variable_declarator')) {
                        const value = d.childForFieldName('value') ?? (d.namedChildren.length > 1 ? d.namedChildren[d.namedChildren.length - 1] : null);
                        bind(d.childForFieldName('name') ?? d.namedChildren[0], (typeNode && namedType(typeNode.text)) ?? valueType(value));
                    }
                }
            } else { // Kotlin
                const v = n.namedChildren.find(c => c.type === 'variable_declaration');
                const declared = v?.namedChildren.find(c => c.type === 'user_type');
                bind(v?.namedChildren.find(c => c.type === 'simple_identifier'), declared ? namedType(declared.text) : valueType(n.namedChildren[n.namedChildren.length - 1]));
            }
        }
    }
    return result();
}

/** Python `self.client = ...` in a method, or `client: Client` in the class body itself: the attribute, and the method. */
function pythonAttribute(assignment: Parser.SyntaxNode, typeNode: Parser.SyntaxNode): { name: Parser.SyntaxNode; method?: Parser.SyntaxNode } | undefined {
    const left = assignment.childForFieldName('left');
    if (left?.type === 'identifier') {
        const body = assignment.parent?.type === 'expression_statement' ? assignment.parent.parent : undefined;
        return typeNode.type === 'class_definition' && body?.parent?.id === typeNode.id ? { name: left } : undefined;
    }
    if (left?.type !== 'attribute' || !SELF_RECEIVERS.has(left.childForFieldName('object')?.text ?? '')) return undefined;
    let method = assignment.parent;
    while (method && method.type !== 'function_definition') method = method.parent;
    const name = left.childForFieldName('attribute');
    return name ? { name, method: method ?? undefined } : undefined;
}

/**
 * A PHP property is declared `$client` and accessed `$this->client`: the
 * member's name is the declared one without `$`, as a `name` node so that
 * typeBindings accepts it.
 */
function phpPropertyName(variable: Parser.SyntaxNode | null | undefined): Parser.SyntaxNode | undefined {
    return variable?.type === 'variable_name' ? variable.namedChildren.find(c => c.type === 'name') : variable ?? undefined;
}

/**
 * Locals' collection types as written, for loops over them and element
 * access: `items: list[Repo] = []` (Python), `cs := []*Client{}` and
 * `make([]Repo, n)` (Go), `let cs: Vec<Client>` (Rust), `List<Repo> rs`
 * (Java, C#).
 */
export function localRawTypes(defNode: Parser.SyntaxNode): Map<string, string> {
    const types = new Map<string, string>();
    const set = (name: Parser.SyntaxNode | null | undefined, raw: string | undefined) => {
        if (name && raw && /identifier$/.test(name.type) && !types.has(name.text)) types.set(name.text, raw);
    };
    for (const n of ownNodes(defNode, ['assignment', 'short_var_declaration', 'let_declaration', 'local_variable_declaration', 'variable_declaration', 'declaration'])) {
        switch (n.type) {
            case 'declaration': { // C++ `std::vector<Client> cs;`
                const raw = cppDeclaredType(n.childForFieldName('type'));
                for (const d of declarators(n)) set(declaredName(d), raw);
                break;
            }
            case 'assignment': // Python `items: list[Repo] = []`
                set(n.childForFieldName('left'), n.childForFieldName('type')?.text);
                break;
            case 'short_var_declaration': { // Go
                const left = n.childForFieldName('left')?.namedChildren ?? [];
                const right = n.childForFieldName('right')?.namedChildren ?? [];
                left.forEach((l, i) => {
                    const v = right[i];
                    if (v?.type === 'composite_literal') set(l, v.childForFieldName('type')?.text);
                    else if (v?.type === 'call_expression' && v.childForFieldName('function')?.text === 'make') {
                        set(l, v.childForFieldName('arguments')?.namedChildren[0]?.text);
                    }
                });
                break;
            }
            case 'let_declaration': // Rust
                set(n.childForFieldName('pattern'), n.childForFieldName('type')?.text);
                break;
            default: { // Java, C#
                const typeNode = n.childForFieldName('type') ?? n.namedChildren[0];
                if (!typeNode || typeNode.text === 'var' || typeNode.type === 'implicit_type') break;
                for (const d of n.namedChildren.filter(c => c.type === 'variable_declarator')) set(d.childForFieldName('name') ?? d.namedChildren[0], typeNode.text);
            }
        }
    }
    return types;
}

/** `xs[0]`, `m["k"]`, `cs.get(0)`, `q.peek()`: the collection expression an element is taken from. */
export function elementAccessBase(text: string): string | undefined {
    const index = /^(.+?)\[[^\[\]]*\]$/s.exec(text);
    if (index) return index[1];
    const getter = /^(.+)\.(?:get|getFirst|getLast|peek|peekFirst|peekLast|poll|pollFirst|pollLast|pop|element|first|last|elementAt)\([^()]*\)$/s.exec(text);
    return getter ? getter[1] : undefined;
}

/**
 * Fields' declared types as written (`Nodes []Node`, `items: Vec<Item>`,
 * `List<Client> clients`), for the element type of a loop over a field.
 */
export function memberRawTypes(typeNodes: Parser.SyntaxNode[]): Map<string, string> {
    const types = new Map<string, string>();
    for (const t of typeNodes) {
        for (const n of t.type === 'class_definition' ? t.descendantsOfType('assignment') : []) { // Python `self.items: list[Item] = []`, `self.items = items`
            const attribute = pythonAttribute(n, t), right = n.childForFieldName('right');
            const raw = n.childForFieldName('type')?.text
                ?? (attribute?.method && right?.type === 'identifier' ? parameterRawTypes(attribute.method).get(right.text) : undefined);
            if (attribute && raw && !types.has(attribute.name.text)) types.set(attribute.name.text, raw);
        }
        for (const n of t.descendantsOfType('field_declaration')) {
            const direct = n.namedChildren.filter(c => c.type === 'field_identifier'); // Go, Rust
            const names = direct.length > 0 ? direct : declarators(n).map(declaredName).filter((d): d is Parser.SyntaxNode => d?.type === 'field_identifier'); // C++
            const typeNode = n.childForFieldName('type') ?? n.namedChildren.find(c => c.type === 'variable_declaration')?.namedChildren[0];
            if (!typeNode) continue;
            const declared = names.length > 0 ? names : n.descendantsOfType('variable_declarator').map(d => d.childForFieldName('name') ?? d.namedChildren[0]);
            for (const name of declared) if (name && !types.has(name.text)) types.set(name.text, typeNode.text);
        }
    }
    return types;
}

/**
 * What a value is known to be: the type it constructs, or else the result of
 * the call that produced it, written `callee()` for the update pipeline to
 * resolve through the callee's declared return type.
 */
function valueType(expr: Parser.SyntaxNode | null | undefined, names?: ReadonlyMap<string, string>): string | undefined {
    // Python: `names` has the types of the function's parameters.
    switch (names && expr?.type) {
        case 'identifier': return names!.get(expr!.text);
        case 'parenthesized_expression':
        case 'await': return valueType(expr!.namedChildren[0], names);
        case 'conditional_expression': // `Client() if on else None`
        case 'boolean_operator': { // `client or Client()`
            const [first, second, third] = expr!.namedChildren;
            if (expr!.type === 'boolean_operator' && expr!.childForFieldName('operator')?.text !== 'or') return undefined;
            const values = (third ? [first, third] : [first, second]).filter(v => v && v.type !== 'none').map(v => valueType(v, names));
            return new Set(values).size === 1 ? values[0] : undefined;
        }
    }
    const constructed = constructedType(expr);
    if (constructed || !expr) return constructed;
    // Rust `load()?`: the value inside the Result, resolved by the pipeline.
    if (expr.type === 'try_expression') {
        const inner = valueType(expr.namedChildren[0]);
        return inner?.endsWith(')') ? `${inner}?` : undefined;
    }
    const callee = expr.type === 'call' || expr.type === 'call_expression' ? (expr.childForFieldName('function') ?? expr.namedChildren[0])
        : expr.type === 'method_invocation' ? expr : undefined;
    if (!callee) return undefined;
    let text = expr.type === 'method_invocation'
        ? [expr.childForFieldName('object')?.text, expr.childForFieldName('name')?.text].filter(Boolean).join('.')
        : callee.text;
    // `text = text.copy()` with a parameter `text: Text`: what `Text.copy` returns.
    const head = names && /^(\w+)\./.exec(text)?.[1], known = head && names!.get(head);
    if (known) text = `${known}${text.slice(head.length)}`;
    // A chain of argument-less calls is kept too: `find().unwrap` → `find().unwrap()`.
    return /^[\w$.:]+(?:\(\)\??[\w$.:]*)*$/.test(text) ? `${text.replace(/::/g, '.')}()` : undefined;
}

const LOCAL_DECLARATIONS = ['assignment', 'named_expression', 'assignment_expression', 'local_variable_declaration', 'variable_declaration', 'short_var_declaration', 'let_declaration', 'property_declaration',
    'for_statement', 'enhanced_for_statement', 'foreach_statement', 'for_expression', 'declaration', 'for_range_loop'];

/** The type an expression constructs: `Client()`, `new Client()`, `&pkg.T{}`, `T { .. }`, `T::new()`. */
function constructedType(expr: Parser.SyntaxNode | null | undefined): string | undefined {
    if (!expr) return undefined;
    switch (expr.type) {
        case 'call': { // Python: calling a class constructs it
            const f = expr.childForFieldName('function');
            return f && (f.type === 'identifier' || f.type === 'attribute') ? pythonType(f.text) : undefined;
        }
        case 'new_expression': // C++ `new Client()`
            return namedType(expr.childForFieldName('type')?.text ?? '');
        case 'object_creation_expression': // Java, C#
            return namedType((expr.childForFieldName('type') ?? expr.namedChildren[0])?.text ?? '');
        case 'composite_literal': { // Go `T{}`, `Stack[int]{}`
            const type = expr.childForFieldName('type');
            return namedType((type?.type === 'generic_type' ? type.childForFieldName('type') : type)?.text ?? '');
        }
        case 'unary_expression': // Go `&T{}`
            return expr.childForFieldName('operator')?.text === '&' ? constructedType(expr.childForFieldName('operand')) : undefined;
        case 'struct_expression': // Rust
            return namedType(expr.childForFieldName('name')?.text ?? '');
        case 'call_expression': {
            const f = expr.childForFieldName('function') ?? expr.namedChildren[0];
            if (f?.type === 'scoped_identifier') { // Rust `T::new()`: constructors by convention
                const name = f.childForFieldName('name')?.text ?? '';
                return /^(new|default)$|^(new|with|from)_/.test(name) ? namedType(f.childForFieldName('path')?.text ?? '') : undefined;
            }
            return f?.type === 'simple_identifier' ? namedType(f.text) : undefined; // Kotlin `Client()`
        }
    }
    return undefined;
}

/** Base types a class names: Python `class A(Base)`, Java `extends`, C# base list, Kotlin delegation. */
export function baseTypeNames(classNode: Parser.SyntaxNode): string[] {
    const bases: string[] = [];
    const supers = classNode.childForFieldName('superclasses'); // Python
    for (const c of supers?.namedChildren ?? []) if (c.type === 'identifier' || c.type === 'attribute') bases.push(c.text);
    for (const c of classNode.namedChildren) {
        if (c.type === 'superclass') bases.push(c.namedChildren[0]?.text ?? ''); // Java
        else if (c.type === 'base_list') bases.push(...c.namedChildren.map(b => b.text)); // C#
        else if (c.type === 'base_clause') bases.push(...c.namedChildren.map(b => b.text.split('\\').pop()!)); // PHP `extends`
        else if (c.type === 'delegation_specifier') bases.push(c.descendantsOfType('user_type')[0]?.text ?? ''); // Kotlin
    }
    return bases.map(b => namedType(b)).filter((b): b is string => !!b);
}

/** `*client.Client`, `&mut Client`, `"Client"`, `Optional[Client]` → `Client`; anything else → undefined. */
function namedType(text: string): string | undefined {
    let t = withoutNone(text).replace(/^\?/, '').replace(/^&\s*(?:'\w+\s+)?(?:mut\s+)?/, '').replace(/^\*+/, '').replace(/^(?:dyn|impl)\s+/, '');
    // Type arguments of an enclosing type are not part of its path: `SkipList<K, C>::Iterator`.
    const segments = splitTypePath(t);
    const name = segments.pop() ?? '';
    // Type names are capitalized; this also skips primitives such as `int`.
    if (!/^_*[A-Z]\w*$/.test(name)) return undefined;
    // A nested type keeps the enclosing types it is written with: `SkipList.Iterator`,
    // `Map.Entry`. A lowercase segment is a module or namespace and ends the path.
    const outer: string[] = [];
    while (segments.length > 0 && /^_*[A-Z]\w*$/.test(segments[segments.length - 1])) outer.unshift(segments.pop()!);
    return [...outer, name].join('.');
}

/** namedType for Python, with the module as written: `futures.Future`. The update pipeline looks for the class in that module only. */
function pythonType(text: string): string | undefined {
    const type = namedType(text);
    if (type === 'Any') return undefined;
    const module = type && /^((?:(?!_*[A-Z])\w+\.)+)_*[A-Z]/.exec(withoutNone(text));
    return module ? `${module[1]}${type}` : type;
}

/** `a::B<K, C>::D` → [`a`, `B`, `D`]; type arguments of the last segment are kept. */
function splitTypePath(text: string): string[] {
    const parts: string[] = [];
    let depth = 0, current = '';
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '<' || ch === '[') depth++;
        else if (ch === '>' || ch === ']') depth--;
        const sep = depth === 0 && (ch === '.' ? 1 : ch === ':' && text[i + 1] === ':' ? 2 : 0);
        if (sep) {
            parts.push(current.replace(/\s*[<\[].*$/s, '').trim());
            current = '';
            i += sep - 1;
            continue;
        }
        current += ch;
    }
    parts.push(current.trim());
    return parts;
}

/**
 * Modifiers, annotations and decorators declared on a definition: Java and
 * Kotlin `modifiers` (`@Override private static`), C# `[Attr]` and `modifier`,
 * Rust and PHP `visibility_modifier`, Python `@decorator` lines.
 */
export function declaredModifiers(defNode: Parser.SyntaxNode): string[] {
    const out: string[] = [];
    if (defNode.parent?.type === 'decorated_definition') {
        for (const c of defNode.parent.namedChildren) if (c.type === 'decorator') out.push(c.text.trim());
    }
    for (const c of defNode.namedChildren) {
        if (c.type === 'modifiers') {
            // Keywords such as `private` are anonymous nodes, so read every child.
            out.push(...c.children.map(m => m.text.trim()));
        } else if (c.type === 'modifier' || c.type === 'visibility_modifier' || c.type === 'attribute_list') {
            out.push(c.text.trim());
        }
    }
    return out.filter(Boolean);
}

/** Visibility named by a modifier keyword, or undefined when none is declared. */
function keywordVisibility(modifiers: readonly string[]): Visibility | undefined {
    for (const m of modifiers) {
        if (m === 'private' || m === 'protected' || m === 'internal') return m;
        if (m === 'public' || m.startsWith('pub')) return 'public';
    }
    return undefined;
}

/** `new Client()` is a receiver of type `Client`; `a::b` is written `a.b`. */
function normalizeQualifier(qualifier: string): string {
    const constructed = /^new\s+([\w.]+)\s*(?:<.*>)?\s*\(.*\)$/s.exec(qualifier.trim());
    return (constructed ? constructed[1] : qualifier.trim()).replace(/::|\??->/g, '.');
}

function hasAncestorOfType(node: Parser.SyntaxNode, types: ReadonlySet<string>): boolean {
    for (let p = node.parent; p; p = p.parent) if (types.has(p.type)) return true;
    return false;
}

/** The names an assignment target binds: `a`, `a, b`, `(a, *b)`; not the `a` of `a.x = 1` or `f().x = 1`. */
function boundIdentifiers(target: Parser.SyntaxNode): Parser.SyntaxNode[] {
    if (target.type === 'identifier') return [target];
    if (!['pattern_list', 'tuple_pattern', 'list_pattern', 'list_splat_pattern', 'parenthesized_expression'].includes(target.type)) return [];
    return target.namedChildren.flatMap(boundIdentifiers);
}

/** `Optional[Service]`, `Service | None`, `"Service"`, `pkg.Service` → `Service` / `pkg.Service`; anything else (generics, unions) → undefined. */
function annotationType(text: string): string | undefined {
    const t = withoutNone(text);
    return /^[A-Za-z_][\w.]*$/.test(t) ? t : undefined;
}

/**
 * The classes that a function returns new objects of: `return LLMService()` in one branch, `return
 * Embedded()` in another. Undefined when it says itself what it returns, or returns anything else but `None`.
 */
function createdByReturns(fn: Parser.SyntaxNode): string[] | undefined {
    if (fn.childForFieldName('return_type') || fn.parent?.type === 'decorated_definition' || fn.children.some(c => c.type === 'async')) return undefined;
    if (ownNodes(fn, ['yield']).length > 0) return undefined;
    const types = new Set<string>();
    for (const statement of ownNodes(fn, ['return_statement'])) {
        const value = statement.namedChildren.find(c => c.type !== 'comment');
        if (!value || value.type === 'none') continue;
        const type = value.type === 'call' ? value.childForFieldName('function')?.text ?? '' : '';
        if (!/^(?:[A-Za-z_]\w*\.)*_*[A-Z]\w*$/.test(type)) return undefined;
        types.add(type);
    }
    return types.size > 0 ? [...types].sort() : undefined;
}

/**
 * Python module-level variables with a provable type. Every binding of the name
 * in the file (module level, a function that declares it `global`) must be `None`
 * or the same typed value: a constructor or function call (`svc = Service()`,
 * `svc = make()`) or an annotation (`svc: Service = ...`). Any other binding
 * (a different call, a loop, an import, a def, `+=`) gives no type. The call is
 * kept as written; whether it names a class or a function with a return
 * annotation is decided when it is resolved against the whole index.
 * `bound` has every name that the module binds other than by an import.
 */
function pythonModuleVars(root: Parser.SyntaxNode): { vars: Record<string, ModuleVar>; bound: Set<string> } {
    const bindings = new Map<string, Array<ModuleVar | 'none' | 'other' | 'import'>>();
    const bindTo = (name: string, what: ModuleVar | 'none' | 'other' | 'import') => {
        const list = bindings.get(name);
        if (list) list.push(what); else bindings.set(name, [what]);
    };
    const parentOf = perNode(n => n.parent);
    const nested = (n: Parser.SyntaxNode, types: string[]) => { for (let p = parentOf(n); p; p = parentOf(p)) if (types.includes(p.type)) return p; return null; };
    const assignmentValue = (a: Parser.SyntaxNode): ModuleVar | 'none' | 'other' => {
        const annotation = a.childForFieldName('type');
        const right = a.childForFieldName('right');
        if (annotation) {
            const type = annotationType(annotation.text);
            return type ? { type } : 'other';
        }
        if (!right) return 'other';
        if (right.type === 'none') return 'none';
        if (right.type === 'call') {
            const fn = right.childForFieldName('function')?.text ?? '';
            return /^[A-Za-z_][\w.]*$/.test(fn) ? { call: fn } : 'other';
        }
        return 'other';
    };
    const globalStatements = root.descendantsOfType('global_statement');
    const declaredGlobal = perNode(fn => new Set(globalStatements
        .filter(g => nested(g, ['function_definition'])?.id === fn.id).flatMap(g => g.namedChildren.map(c => c.text))));
    for (const a of root.descendantsOfType(['assignment', 'augmented_assignment', 'for_statement', 'named_expression'])) {
        const fn = nested(a, ['function_definition']);
        const owner = nested(a, ['function_definition', 'class_definition']);
        if (owner && owner.type === 'class_definition' && !fn) continue; // a class attribute
        const left = a.childForFieldName('left') ?? a.childForFieldName('name');
        const ids = left ? boundIdentifiers(left) : [];
        const globals = fn ? declaredGlobal(fn) : undefined;
        for (const id of ids) {
            if (owner && !(owner.type === 'function_definition' && globals?.has(id.text))) continue; // a local
            bindTo(id.text, a.type === 'assignment' && left?.type === 'identifier' ? assignmentValue(a) : 'other');
        }
    }
    for (const n of root.descendantsOfType(['import_statement', 'import_from_statement', 'function_definition', 'class_definition', 'as_pattern_target', 'case_pattern'])) {
        const owner = nested(n, ['function_definition', 'class_definition']);
        const globals = owner?.type === 'function_definition' ? declaredGlobal(owner) : undefined;
        if (owner && !globals?.size) continue;
        const bind = (name: string, what: 'other' | 'import') => { if (!owner || globals!.has(name)) bindTo(name, what); };
        if (n.type === 'function_definition' || n.type === 'class_definition') {
            const name = n.childForFieldName('name')?.text;
            if (name) bind(name, 'other');
        } else if (n.type === 'as_pattern_target') {
            for (const id of boundIdentifiers(n.namedChildren[0])) bind(id.text, 'other');
        } else if (n.type === 'case_pattern') {
            for (const id of n.descendantsOfType('identifier')) bind(id.text, 'other');
        } else {
            for (let i = 0; i < n.childCount; i++) {
                const child = n.child(i)!;
                if (n.type === 'import_from_statement' && n.fieldNameForChild(i) !== 'name') continue;
                const id = child.type === 'aliased_import' ? child.childForFieldName('alias') : child.type === 'dotted_name' ? child.namedChildren[0] : null;
                if (id) bind(id.text, 'import');
            }
        }
    }
    const functions = root.namedChildren.filter(n => n.type === 'function_definition');
    const result: Record<string, ModuleVar> = {};
    for (const [name, list] of bindings) {
        const typed = list.filter((b): b is ModuleVar => typeof b !== 'string');
        if (typed.length === 0 || list.includes('other') || list.includes('import')) continue;
        if (typed.some(t => t.call !== typed[0].call || t.type !== typed[0].type)) continue;
        const { call } = typed[0];
        const makers = call && bindings.get(call)?.length === 1 ? functions.filter(f => f.childForFieldName('name')?.text === call) : [];
        const returns = makers.length === 1 ? createdByReturns(makers[0]) : undefined;
        result[name] = returns ? { ...typed[0], returns } : typed[0];
    }
    return { vars: result, bound: new Set([...bindings].filter(([, list]) => list.some(b => b !== 'import')).map(([name]) => name)) };
}

function hasErrorAncestor(node: Parser.SyntaxNode): boolean {
    for (let p = node.parent; p; p = p.parent) if (p.type === 'ERROR') return true;
    return false;
}

/** Languages whose all-caps calls are preprocessor macros. */
const MACRO_CALL_LANGUAGES = new Set(['c', 'cpp']);

/**
 * Scopes that are indexed but do not qualify their members' names. A C++
 * namespace is open: its members are defined across files, out of line, and
 * called unqualified from inside it.
 */
const TRANSPARENT_SCOPES = new Set(['namespace_definition']);

/**
 * Class bodies of anonymous classes (Java `new Runnable() { .. }`, Kotlin
 * `object : Runnable { .. }`). Their methods have no name of their own to
 * qualify them, and as members of the enclosing type they would take the
 * name of its same-named methods.
 */
const ANONYMOUS_CLASS_TYPES = new Set(['object_creation_expression', 'object_literal']);

/** Symbol types whose members are qualified by their name (`file#Type.member`). */
const OWNER_SYMBOL_TYPES = new Set<SymbolType>(['class', 'interface', 'module']);

/** Words of import statements that never name a file. */
const IMPORT_KEYWORDS = new Set(['import', 'from', 'as', 'pub', 'crate', 'self', 'super', 'include_once', 'require_once', 'dirname', '__dir__', '__file__', 'php', 'h', 'hpp']);

/**
 * Optimized Generic TreeSitterParser that delegates language-specific logic to LanguageProviders.
 */
export class TreeSitterParser implements CodeParser {
    private readonly queries = new Map<LanguageProvider, Parser.Query>();
    private parser: Parser;
    private registry: LanguageRegistry;

    constructor() {
        this.parser = new Parser();
        this.registry = LanguageRegistry.getInstance();
    }

    /** Parsed headers, by path, for the field types of classes declared in them. */
    private static headerTrees = new Map<string, { stamp: string | undefined; root: Parser.SyntaxNode }>();

    /**
     * The definitions of class `name` in the headers a C/C++ file includes
     * with quotes, and in the headers those include, two levels deep.
     */
    private includedTypeNodes(root: Parser.SyntaxNode, filePath: string, name: string, provider: LanguageProvider): Parser.SyntaxNode[] {
        const found: Parser.SyntaxNode[] = [];
        const seen = new Set<string>([filePath]);
        let frontier: Array<{ root: Parser.SyntaxNode; file: string }> = [{ root, file: filePath }];
        for (let depth = 0; depth < 2 && found.length === 0; depth++) {
            const next: Array<{ root: Parser.SyntaxNode; file: string }> = [];
            for (const { root: r, file } of frontier) {
                for (const include of r.descendantsOfType('preproc_include')) {
                    const pathNode = include.childForFieldName('path');
                    const { text, quoted } = pathNode ? includePathText(pathNode) : { text: '', quoted: false };
                    const header = quoted ? resolveQuotedInclude(file, text) : undefined;
                    if (!header || seen.has(header)) continue;
                    seen.add(header);
                    const headerRoot = this.parseHeader(header, provider);
                    if (!headerRoot) continue;
                    found.push(...headerRoot.descendantsOfType(['class_specifier', 'struct_specifier'])
                        .filter(c => c.childForFieldName('name')?.text === name && c.childForFieldName('body')));
                    next.push({ root: headerRoot, file: header });
                }
            }
            frontier = next;
        }
        return found;
    }

    private parseHeader(file: string, provider: LanguageProvider): Parser.SyntaxNode | undefined {
        try {
            const stamp = fileStamp(file);
            const cached = TreeSitterParser.headerTrees.get(file);
            if (cached && stamp !== undefined && cached.stamp === stamp) return cached.root;
            const source = fs.readFileSync(file, 'utf8');
            const root = this.parser.parse(provider.preprocessSource ? provider.preprocessSource(source) : source).rootNode;
            if (TreeSitterParser.headerTrees.size >= 256) TreeSitterParser.headerTrees.delete(TreeSitterParser.headerTrees.keys().next().value!);
            TreeSitterParser.headerTrees.set(file, { stamp, root });
            return root;
        } catch {
            return undefined;
        }
    }

    public supports(filePath: string): boolean {
        return this.registry.getProvider(filePath) !== undefined;
    }

    /**
     * Extracts a leading comment (sibling) or a leading string docstring (Python)
     * for a captured definition node. Captured as "intent" for the knowledge base (P1).
     */
    private extractTreeSitterDocstring(captureNode: Parser.SyntaxNode, provider?: LanguageProvider): string | undefined {
        // Python (PEP 257): prefer the body's leading string literal over a preceding `#` comment.
        if (provider?.languageName === 'python') {
            const body = captureNode.childForFieldName('body');
            const firstStmt = body?.firstNamedChild;
            if (firstStmt?.type === 'expression_statement') {
                const str = firstStmt.firstNamedChild;
                if (str?.type === 'string') {
                    const raw = str.text.replace(/^[rRuUfFbB]{0,2}(?:"""|'''|"|')|(?:"""|'''|"|')$/g, '').trim();
                    if (raw) return raw;
                }
            }
        }
        // Look for an immediately preceding comment node (sibling)
        const prev = captureNode.previousNamedSibling;
        if (prev && (prev.type === 'comment' || prev.type === 'block_comment'
                     || prev.type === 'line_comment' || prev.type === 'doc_comment'
                     || prev.type === 'documentation_comment' || prev.type === 'multiline_comment')) {
            let text: string;
            if (provider?.normalizeDocstring) {
                text = provider.normalizeDocstring(prev.text);
            } else {
                text = prev.text
                    .replace(/^\/\*\*?|\*\/$|^\/\/\/?|^#+\s?|^\s*\*\s?/gm, '')
                    .trim();
            }
            // Ignore section-divider comments (e.g. `# ------`) in Python.
            if (provider?.languageName === 'python' && /^[-=_*#~─━]{3,}$/.test(text)) {
                return undefined;
            }
            return text || undefined;
        }
        // Python: check first child for string node (docstring)
        const firstChild = captureNode.firstNamedChild;
        if (firstChild && (firstChild.type === 'string' || firstChild.type === 'expression_statement')) {
            const possibleDocstring = firstChild.firstNamedChild ?? firstChild;
            if (possibleDocstring.type === 'string' || possibleDocstring.type === 'string_content') {
                const raw = possibleDocstring.text.replace(/^["'`]{1,3}|["'`]{1,3}$/g, '').trim();
                return raw || undefined;
            }
        }
        return undefined;
    }

    public async parse(filePath: string, commit: string, version: number): Promise<DeltaGraph> {
        const provider = this.registry.getProvider(filePath);
        if (!provider) throw new Error(`Unsupported language for file: ${filePath}`);

        const normalizedFilePath = path.resolve(filePath);
        const canonicalFilePath = toCanonical(normalizedFilePath);
        
        this.parser.setLanguage(provider.getLanguage());

        const sourceCode = fs.readFileSync(normalizedFilePath, 'utf8');
        const tree = this.parser.parse(provider.preprocessSource ? provider.preprocessSource(sourceCode) : sourceCode);
        
        let query = this.queries.get(provider);
        try {
            // Compiling takes far longer than parsing a small file (C++: 100 ms).
            if (!query) this.queries.set(provider, query = new Parser.Query(provider.getLanguage(), provider.getQuery()));
        } catch (err: any) {
            throw new Error(`TreeSitterQueryError in ${normalizedFilePath} (${provider.languageName}): ${err.message}`);
        }
        
        const matches = query.matches(tree.rootNode);

        const nodes: CodeNode[] = [];
        const edges: RawCodeEdge[] = [];
        const importWords = new Set<string>();

        // 1. File Node
        nodes.push({
            qualified_name: canonicalFilePath,
            symbol_type: 'file',
            language: provider.languageName,
            file_path: normalizedFilePath,
            start_line: 1,
            end_line: sourceCode.split('\n').length,
            visibility: 'public',
            is_generated: false,
            last_updated_commit: commit,
            version: version,
            checksum: calculateChecksum(sourceCode),
            loc: sourceCode.split('\n').length
        });

        // 2. Map for context-aware relation extraction
        const nodeToSymbolMap = new Map<number, string>(); 

        // Asking a node for its parent walks down from the root: once per node is enough.
        const parentOf = perNode(n => n.parent);
        const inErrorRegion = (n: Parser.SyntaxNode) => tree.rootNode.hasError && hasErrorAncestor(n);

        // First pass: Extract Definitions. Names are collected before qnames are
        // built because a definition's qname depends on its owner (below).
        interface Definition { node: Parser.SyntaxNode; match: Parser.QueryMatch; prefix: string; type: SymbolType; name: string }
        const definitions: Definition[] = [];
        const definitionById = new Map<number, Definition>();
        for (const match of matches) {
            for (const capture of match.captures) {
                if (capture.name.endsWith('.def')) {
                    const node = capture.node;
                    const prefix = capture.name.split('.')[0];
                    const type = provider.mapCaptureToSymbolType(capture.name);
                    
                    // Find name capture within the same match
                    const nameCapture = match.captures.find(c => c.name === `${prefix}.name`);
                    let name = nameCapture?.node.text;
                    
                    if (!name) {
                        const idNode = node.childForFieldName('name') || 
                                       node.children.find(c => c.type.includes('identifier'));
                        name = idNode ? idNode.text : `unknown_${node.type}_${node.startPosition.row}`;
                    }

                    if (hasAncestorOfType(node, ANONYMOUS_CLASS_TYPES)) continue;

                    // C++ `Client::configure`: the owner comes from provider.ownerTypeName.
                    if (node.type === 'function_definition' && name.includes('::')) name = name.slice(name.lastIndexOf('::') + 2);
                    const def: Definition = { node, match, prefix, type, name };
                    definitions.push(def);
                    if (!definitionById.has(node.id)) definitionById.set(node.id, def);
                }
            }
        }

        // A member is qualified by its enclosing types, `file#Outer.Inner.member`,
        // as the TypeScript parser does; otherwise a method and a same-named free
        // function in one file would collapse into a single node. Only types
        // qualify, except in Python, where a function nested in a function is
        // qualified too: decorators make `wrapper` a name every module repeats.
        const qualifiesNestedFunctions = provider.languageName === 'python';
        const isFunction = (type: SymbolType) => type === 'function' || type === 'method';
        const ownerPath = (def: Definition): string[] => {
            const owners: string[] = [];
            // A class inside a function keeps its plain name, so its members do too.
            let inType = false;
            for (let current = def.node.parent; current; current = current.parent) {
                const owner = definitionById.get(current.id);
                if (!owner || TRANSPARENT_SCOPES.has(current.type)) continue;
                if (OWNER_SYMBOL_TYPES.has(owner.type)) {
                    inType = true;
                    owners.unshift(owner.name);
                } else if (qualifiesNestedFunctions && !inType && isFunction(def.type) && isFunction(owner.type)) {
                    owners.unshift(owner.name);
                }
            }
            const receiverType = provider.ownerTypeName?.(def.node);
            if (receiverType) owners.push(receiverType);
            return owners;
        };

        // Each definition's name as written: qnames are lowercase, and `Env()`
        // must not resolve to a function `env` (PHP names are case-insensitive).
        const spelledAs = new Map<string, string>();
        const sameSpelling = (hit: string | undefined, name: string) =>
            hit !== undefined && (provider.languageName === 'php' || spelledAs.get(hit) === undefined || spelledAs.get(hit) === name) ? hit : undefined;

        // Member paths (the part after '#') that name a type, for scope lookup.
        const typeScopes = new Set<string>();
        for (const def of definitions) {
            const { node, match, prefix, type, name } = def;
            const memberPath = [...ownerPath(def), name].join('.');
            if (OWNER_SYMBOL_TYPES.has(type)) typeScopes.add(memberPath.toLowerCase());
            const qname = toCanonical(`${normalizedFilePath}#${memberPath}`);

            // Metadata Extraction
            const paramsCapture = match.captures.find(c => c.name === `${prefix}.params`);
            const returnCapture = match.captures.find(c => c.name === `${prefix}.return`);
            const modifiersCapture = match.captures.find(c => c.name === `${prefix}.modifiers`);
            const modifiers = modifiersCapture ? modifiersCapture.node.text.split(/\s+/) : declaredModifiers(node);

            nodes.push({
                qualified_name: qname,
                symbol_type: type,
                language: provider.languageName,
                file_path: normalizedFilePath,
                start_line: node.startPosition.row + 1,
                end_line: node.endPosition.row + 1,
                visibility: provider.visibilityOf?.(node, name, modifiers) ?? keywordVisibility(modifiers) ?? 'public',
                is_generated: false,
                last_updated_commit: commit,
                version: version,
                loc: node.endPosition.row - node.startPosition.row + 1,
                cyclomatic: MetricsCalculator.calculateCyclomaticComplexityTreeSitter(node, provider.getDecisionPoints()),
                signature: paramsCapture ? `${name}${paramsCapture.node.text}` : undefined,
                return_type: returnCapture ? returnCapture.node.text.replace(/^[:\s->]+/, '') : undefined,
                modifiers: modifiers.length > 0 ? modifiers : undefined,
                docstring: this.extractTreeSitterDocstring(node, provider)
            });

            edges.push({
                from_qname: canonicalFilePath,
                to_qname: qname,
                edge_type: 'defines',
                dynamic: false
            });

            nodeToSymbolMap.set(node.id, qname);
            spelledAs.set(qname, name);
        }

        // Build member path → qname index for intra-file call resolution (P8-2)
        const localSymbolMap = new Map<string, string>();
        for (const [, qname] of nodeToSymbolMap) {
            const hashIdx = qname.lastIndexOf('#');
            if (hashIdx >= 0) {
                localSymbolMap.set(qname.slice(hashIdx + 1), qname);
            }
        }

        /**
         * Resolves a bare call to a definition in this file. The caller's
         * enclosing types are searched innermost first, but only in languages
         * where a bare call can name a member (Java's `foo()` is `this.foo()`;
         * Python's `foo()` never is). The file scope is searched last.
         */
        const resolveLocal = (name: string, fromQName: string): string | undefined => {
            const hashIdx = fromQName.lastIndexOf('#');
            const callerPath = hashIdx >= 0 ? fromQName.slice(hashIdx + 1).split('.') : [];
            if (provider.implicitMemberCalls) {
                for (let i = callerPath.length; i > 0; i--) {
                    const scope = callerPath.slice(0, i).join('.');
                    if (!typeScopes.has(scope)) continue;
                    const hit = localSymbolMap.get(`${scope}.${name}`);
                    if (hit) return hit;
                }
            }
            if (qualifiesNestedFunctions) {
                // A nested function is visible to its enclosing functions and its siblings.
                for (let i = callerPath.length; i > 0; i--) {
                    const scope = callerPath.slice(0, i).join('.');
                    if (typeScopes.has(scope)) continue;
                    const hit = localSymbolMap.get(`${scope}.${name}`);
                    if (hit) return hit;
                }
            }
            return localSymbolMap.get(name);
        };

        /**
         * Resolves `self.name` to a member of the caller's own type. The owner
         * is the caller's member path minus the caller itself, so a Go method
         * resolves even though its type is declared elsewhere in the file.
         */
        const resolveOwnMember = (name: string, fromQName: string): string | undefined => {
            const hashIdx = fromQName.lastIndexOf('#');
            if (hashIdx < 0) return undefined;
            const callerPath = fromQName.slice(hashIdx + 1).split('.');
            if (callerPath.length < 2) return undefined;
            return localSymbolMap.get(`${callerPath.slice(0, -1).join('.')}.${name}`);
        };

        /**
         * The type that owns a definition: its enclosing class (with the class
         * node, for its bases), or for a Go method its receiver type.
         */
        const ownerOf = (defNode: Parser.SyntaxNode): { name: string; node?: Parser.SyntaxNode } | undefined => {
            for (let p = defNode.parent; p; p = p.parent) {
                const d = definitionById.get(p.id);
                if (d && OWNER_SYMBOL_TYPES.has(d.type) && !TRANSPARENT_SCOPES.has(p.type)) return { name: d.name, node: p };
            }
            const receiverType = provider.ownerTypeName?.(defNode);
            return receiverType ? { name: receiverType } : undefined;
        };
        // C/C++: a class whose methods are defined here is usually declared in
        // an included header, and its fields with it.
        const typeNodesOf = (typeName: string): Parser.SyntaxNode[] => {
            const local = definitions.filter(d => d.name === typeName && OWNER_SYMBOL_TYPES.has(d.type)).map(d => d.node);
            if (local.length > 0 || !MACRO_CALL_LANGUAGES.has(provider.languageName)) return local;
            return this.includedTypeNodes(tree.rootNode, normalizedFilePath, typeName.split('.').pop()!, provider);
        };
        const memberTypeCache = new Map<string, Map<string, string>>();
        const memberTypesOf = (typeName: string) => {
            let types = memberTypeCache.get(typeName);
            if (!types) {
                // Every definition of the type in this file: a Rust struct and
                // its impl blocks, or a Go type and its methods' receiver.
                memberTypeCache.set(typeName, types = memberTypes(typeNodesOf(typeName)));
            }
            return types;
        };
        const localTypeCache = new Map<number, Map<string, string>>();
        const memberRawTypeCache = new Map<string, Map<string, string>>();
        const memberRawTypesOf = (typeName: string) => {
            let types = memberRawTypeCache.get(typeName);
            if (!types) memberRawTypeCache.set(typeName, types = memberRawTypes(typeNodesOf(typeName)));
            return types;
        };
        /** `self.items`, `this.items`, `l.Nodes` (Go receiver): a field of the caller's own type. */
        const fieldRawTypeIn = (defNode: Parser.SyntaxNode): FieldRawType => {
                const owner = ownerOf(defNode);
                const receiverVar = provider.receiverName?.(defNode);
                return access => {
                    if (!owner || !['selector_expression', 'field_expression', 'field_access', 'attribute', 'member_access_expression', 'navigation_expression'].includes(access.type)) return undefined;
                    const object = access.namedChildren[0];
                    const field = access.namedChildren[access.namedChildren.length - 1];
                    const self = object && (SELF_RECEIVERS.has(object.text) || object.text === receiverVar);
                    return self && field && field.id !== object.id ? memberRawTypesOf(owner.name).get(field.text.replace(/^\./, '')) : undefined;
                };
        };
        const localTypesOf = (defNode: Parser.SyntaxNode) => {
            let types = localTypeCache.get(defNode.id);
            if (!types) localTypeCache.set(defNode.id, types = localTypes(defNode, fieldRawTypeIn(defNode)));
            return types;
        };
        /**
         * Python: the type a name has where the call stands, when the code around the call says so:
         * the loop or comprehension that binds it, or an assignment earlier in the function's own block
         * (`headers = Headers(headers)`). Otherwise `undefined`, and all bindings in the function count.
         */
        const loopsIn = perNode(fn => loopsOf(fn, fieldRawTypeIn(fn)));
        /** Names that a statement or block binds, at any depth. */
        const namesBoundBelow = perNode(block => new Set(block.descendantsOfType(['assignment', 'for_statement', 'named_expression', 'as_pattern_target'])
            .flatMap(n => { const target = n.childForFieldName('left') ?? n.childForFieldName('name') ?? n.namedChildren[0]; return target ? boundIdentifiers(target).map(i => i.text) : []; })));
        const typeAtCall = (call: Parser.SyntaxNode, caller: Parser.SyntaxNode, name: string): string | undefined => {
            const names = (n: Parser.SyntaxNode | null) => (n ? boundIdentifiers(n) : []).some(i => i.text === name);
            const rebinds = (block: Parser.SyntaxNode) => namesBoundBelow(block).has(name);
            const typeIn = (loop: Parser.SyntaxNode) => {
                const variable = loopsIn(caller).variableOf(loop.childForFieldName('left'), loop.childForFieldName('right'));
                return variable?.name.text === name ? variable.type : undefined;
            };
            let inside = call;
            for (let p = parentOf(call); p; inside = p, p = parentOf(p)) {
                if (p.id === caller.id) return undefined;
                if (p.type === 'lambda' && p.childForFieldName('parameters')?.descendantsOfType('identifier').some(i => i.text === name)) return undefined;
                if (/_comprehension$|^generator_expression$/.test(p.type)) {
                    const clauses = p.namedChildren.filter(c => c.type === 'for_in_clause' && names(c.childForFieldName('left')));
                    if (clauses.length > 0) return clauses.length === 1 ? typeIn(clauses[0]) : undefined;
                } else if (p.type === 'for_statement' && names(p.childForFieldName('left')) && inside.id === p.childForFieldName('body')?.id) {
                    return rebinds(inside) ? undefined : typeIn(p);
                } else if (p.type === 'block' && parentOf(p)?.id === caller.id) {
                    // Most names are bound nowhere in the function's block.
                    if (!rebinds(p)) return undefined;
                    const before = p.namedChildren.filter(c => c.endIndex <= inside.startIndex).reverse();
                    const last = before.find(rebinds)?.namedChildren[0];
                    if (last?.type !== 'assignment' || last.childForFieldName('left')?.text !== name) return undefined;
                    return pythonType(last.childForFieldName('type')?.text ?? '') ?? valueType(last.childForFieldName('right'), parameterTypes(caller));
                }
            }
            return undefined;
        };

        /** A collection expression's declared type: a parameter, a local, or a field of the caller's own type. */
        const rawTypeOfText = (text: string, defNode: Parser.SyntaxNode, ownerName: string | undefined, receiverVar: string | undefined): string | undefined => {
            if (/^[\w$]+$/.test(text)) {
                return parameterRawTypes(defNode).get(text) ?? localRawTypes(defNode).get(text)
                    ?? (provider.implicitMemberCalls && ownerName ? memberRawTypesOf(ownerName).get(text) : undefined);
            }
            const field = /^([\w$]+)\.([\w$]+)$/.exec(text);
            if (field && ownerName && (SELF_RECEIVERS.has(field[1]) || field[1] === receiverVar)) return memberRawTypesOf(ownerName).get(field[2]);
            return undefined;
        };

        // Python `R = TypeVar("R", bound=Repo)` at module level: R stands for its bound.
        const typeVarBounds = new Map<string, string>();
        for (const stmt of tree.rootNode.namedChildren) {
            const assign = stmt.type === 'expression_statement' ? stmt.namedChildren[0] : undefined;
            const call = assign?.type === 'assignment' ? assign.childForFieldName('right') : undefined;
            if (!call || call.type !== 'call' || !/(^|\.)TypeVar$/.test(call.childForFieldName('function')?.text ?? '')) continue;
            const bound = call.childForFieldName('arguments')?.namedChildren.find(a => a.type === 'keyword_argument' && a.childForFieldName('name')?.text === 'bound');
            const boundType = bound && namedType(bound.childForFieldName('value')?.text ?? '');
            const name = assign!.childForFieldName('left')?.text;
            if (name && boundType) typeVarBounds.set(name, boundType);
        }

        // Python `import analyze as A`, `from app import config as cfg`: a call `cfg.save()`
        // is a call on the module the alias stands for. The alias is replaced by that
        // module's dotted path as imported (`app.config`), which the update pipeline matches
        // against the files this file imports, so two modules called `utils` stay apart.
        // An alias made inside a function is that function's own; one that the module or the
        // caller rebinds, or that names two modules in one scope, is followed to none.
        interface ImportAlias { alias: string; module: string; scope: Parser.SyntaxNode | null }
        const importAliases: ImportAlias[] = [];
        if (provider.languageName === 'python') {
            for (const aliased of tree.rootNode.descendantsOfType('aliased_import')) {
                const name = aliased.childForFieldName('name')?.text;
                const alias = aliased.childForFieldName('alias')?.text;
                const statement = aliased.parent;
                if (!name || !alias || alias === name || !statement) continue;
                const written = statement.type === 'import_from_statement' ? statement.childForFieldName('module_name')?.text.replace(/^\.+/, '') ?? '' : '';
                let scope: Parser.SyntaxNode | null = null;
                let inClass = false;
                for (let p: Parser.SyntaxNode | null = aliased.parent; p; p = p.parent) {
                    if (p.type === 'function_definition') { scope = p; break; }
                    if (p.type === 'class_definition') { inClass = true; break; }
                }
                // A class body's name is the class's attribute, not a name of the module or of its methods.
                if (inClass) continue;
                // `from . import utils as u` names a sibling: the dots stay, so the pipeline can tell it from `sub/utils.py`.
                const dots = statement.type === 'import_from_statement' ? /^\.*/.exec(statement.childForFieldName('module_name')?.text ?? '')![0] : '';
                importAliases.push({ alias, module: written ? `${dots}${written}.${name}` : `${dots}${name}`, scope });
            }
        }
        const enclosingFunction = (n: Parser.SyntaxNode | null): Parser.SyntaxNode | null => {
            for (let p = n; p; p = parentOf(p)) if (p.type === 'function_definition') return p;
            return null;
        };
        /** The module an alias names for a call in `caller`, or undefined when it names none or is ambiguous. */
        const aliasedModule = (alias: string, caller: Parser.SyntaxNode | null): string | undefined => {
            const candidates = importAliases.filter(a => a.alias === alias && (a.scope === null || (caller !== null && (a.scope.id === caller.id
                || (() => { for (let p = caller.parent; p; p = p.parent) if (p.id === a.scope!.id) return true; return false; })()))));
            if (candidates.length === 0) return undefined;
            const innermost = candidates.some(c => c.scope !== null) ? candidates.filter(c => c.scope !== null) : candidates;
            if (new Set(innermost.map(c => c.module)).size !== 1) return undefined;
            // The module or any function from the caller up to the alias's own scope rebinds the name.
            if (innermost[0].scope === null && moduleBound.has(alias)) return undefined;
            for (let fn: Parser.SyntaxNode | null = caller; fn; fn = enclosingFunction(fn.parent)) {
                if (boundNamesOf(fn).has(alias)) return undefined;
                if (innermost[0].scope !== null && fn.id === innermost[0].scope.id) break;
            }
            return innermost[0].module;
        };
        // Python names the file binds to a value outside any function or class (`ok = lambda b: ...`,
        // `w = lines.append`): a call of one is a call of that value, not of a same-named function elsewhere.
        const moduleBound = new Set<string>();
        if (provider.languageName === 'python') {
            for (const target of tree.rootNode.descendantsOfType(['assignment', 'for_statement', 'augmented_assignment'])) {
                if (hasAncestorOfType(target, new Set(['function_definition', 'class_definition']))) continue;
                // `except ImportError: f = None` beside `from a import f`: a call of f is the import's.
                if (target.childForFieldName('right')?.type === 'none') continue;
                const left = target.childForFieldName('left');
                for (const id of left ? boundIdentifiers(left) : []) moduleBound.add(id.text);
            }
        }
        /** Names of the defs and classes a function itself defines: what it calls by those names is its own. */
        const ownDefsOf = perNode((defNode: Parser.SyntaxNode): Set<string> => {
            const names = new Set<string>();
            for (const d of defNode.descendantsOfType(['function_definition', 'class_definition'])) {
                if (d.id === defNode.id) continue;
                let p = parentOf(d);
                while (p && p.type !== 'function_definition' && p.type !== 'class_definition') p = parentOf(p);
                const id = d.childForFieldName('name');
                if (p?.id === defNode.id && id) names.add(id.text);
            }
            return names;
        });
        const boundNamesCache = new Map<number, Set<string>>();
        const boundNamesOf = (defNode: Parser.SyntaxNode): Set<string> => {
            let names = boundNamesCache.get(defNode.id);
            if (!names) {
                names = new Set<string>();
                const params = defNode.childForFieldName('parameters');
                for (const param of params?.namedChildren ?? []) {
                    const id = param.type === 'identifier' ? param : param.descendantsOfType('identifier')[0];
                    if (id) names.add(id.text);
                }
                // What a nested def or class binds is its own, not this function's.
                const ownScope = (n: Parser.SyntaxNode) => { for (let p = parentOf(n); p; p = parentOf(p)) if (p.type === 'function_definition' || p.type === 'class_definition') return p.id === defNode.id; return false; };
                for (const target of defNode.descendantsOfType(['assignment', 'for_statement', 'named_expression', 'augmented_assignment'])) {
                    if (!ownScope(target)) continue;
                    const left = target.childForFieldName('left') ?? target.childForFieldName('name');
                    for (const id of left ? boundIdentifiers(left) : []) names.add(id.text);
                }
                for (const alias of defNode.descendantsOfType(['as_pattern_target', 'function_definition', 'class_definition'])) {
                    if (alias.id === defNode.id || !ownScope(alias)) continue;
                    const id = alias.type === 'as_pattern_target' ? alias.namedChildren[0] : alias.childForFieldName('name');
                    if (id?.type === 'identifier') names.add(id.text);
                }
                boundNamesCache.set(defNode.id, names);
            }
            return names;
        };

        const { vars: moduleVars, bound: moduleOwn } = provider.languageName === 'python' ? pythonModuleVars(tree.rootNode) : { vars: {}, bound: new Set<string>() };
        /** `[x.run() for x in xs]`, `lambda x: x.run()`: names bound by an expression around the node. */
        const boundByExpression = (n: Parser.SyntaxNode, name: string): boolean => {
            for (let p = parentOf(n); p && p.type !== 'function_definition' && p.type !== 'class_definition'; p = parentOf(p)) {
                const targets = p.type === 'lambda' ? [p.childForFieldName('parameters')]
                    : /_comprehension$|^generator_expression$/.test(p.type) ? p.namedChildren.filter(c => c.type === 'for_in_clause').map(c => c.childForFieldName('left')) : [];
                if (targets.some(t => t && (t.text === name || t.descendantsOfType('identifier').some(i => i.text === name)))) return true;
            }
            return false;
        };
        /** Names that a Python function imports itself. */
        const importedIn = perNode(fn => new Set(fn.descendantsOfType(['import_statement', 'import_from_statement'])
            .filter(i => enclosingFunction(i.parent)?.id === fn.id)
            .flatMap(i => i.namedChildren.slice(i.type === 'import_from_statement' ? 1 : 0))
            .map(c => c.type === 'aliased_import' ? c.childForFieldName('alias')?.text : c.type === 'dotted_name' ? c.namedChildren[0]?.text : undefined)));
        /** Whose local variable a name in a call is: the caller's, a function's around it, or an expression's. The nearest scope that has the name decides. */
        const localScope = (call: Parser.SyntaxNode, caller: Parser.SyntaxNode | null, name: string): Parser.SyntaxNode | 'expression' | undefined => {
            if (boundByExpression(call, name)) return 'expression';
            for (let fn = caller; fn; fn = enclosingFunction(fn.parent)) {
                // `try: import utils` / `except ImportError: utils = None` is the module.
                if (globalsOf(fn).has(name) || importedIn(fn).has(name)) return undefined;
                if (boundNamesOf(fn).has(name)) return fn;
            }
            return undefined;
        };
        /** Python calls `v.run()` / `m.v.run()` that may go through a module variable (RawCodeEdge.module_var). */
        const throughVariable: Array<{ edge: RawCodeEdge; qualifier: string; aliased: boolean }> = [];
        const matchedValues = new Set(matches.flatMap(m => m.captures.filter(c => c.name === 'ref.name').map(c => c.node.id)));
        /** Bare names used as values that the file does not define. */
        const bareValues: RawCodeEdge[] = [];
        const globalsOf = perNode(fn => new Set(fn.descendantsOfType('global_statement')
            .filter(g => enclosingFunction(g.parent)?.id === fn.id).flatMap(g => g.namedChildren.map(c => c.text))));

        // `Client()` and `new Client()` name the class, which runs its constructor:
        // who uses what the constructor calls is found through the class.
        const constructors = new Set<string>();
        const isConstructor = (def: Definition, owner: string) => def.node.type === 'constructor_declaration' || isConstructorName(def.name)
            || (provider.languageName === 'cpp' && def.name === owner);
        for (const def of definitions) {
            const owner = isFunction(def.type) ? ownerOf(def.node) : undefined;
            const from = owner?.node && nodeToSymbolMap.get(owner.node.id), to = nodeToSymbolMap.get(def.node.id);
            if (!from || !to || constructors.has(to) || !isConstructor(def, owner!.name)) continue;
            constructors.add(to);
            edges.push({ from_qname: from, to_qname: to, edge_type: 'calls', dynamic: false, call_site_line: def.node.startPosition.row + 1 });
        }

        const importedByName = provider.importedNames?.(tree.rootNode);

        /** The type of `self.x = m.Client()`, with the module that the alias `m` stands for. */
        const attributeType = (written: string): string => {
            const typed = /^((?!_*[A-Z])\w+)\.((?:\w+\.)*_*[A-Z]\w*)$/.exec(written);
            if (!typed || typed[1] === 'self') return written;
            const all = importAliases.filter(a => a.alias === typed[1]), top = all.filter(a => a.scope === null);
            const modules = new Set((top.length > 0 ? top : all).map(a => a.module));
            return modules.size === 1 ? `${[...modules][0]}.${typed[2]}` : written;
        };
        const attributes: Record<string, Record<string, string | null>> = {};
        for (const n of provider.languageName === 'python' ? tree.rootNode.descendantsOfType(['assignment', 'for_statement', 'as_pattern_target', 'named_expression']) : []) {
            const target = n.type === 'as_pattern_target' ? n.namedChildren[0] : n.childForFieldName('left');
            const owner = target ? ownerOf(n) : undefined;
            if (!target || !owner?.name || !owner.node) continue;
            const set: Parser.SyntaxNode[] = target.type === 'attribute' ? [target] : target.type === 'identifier' ? [] : target.descendantsOfType('attribute');
            // `on_done = None` is a place for something, not something: what a subclass has there counts.
            if (n.type === 'assignment' && !n.childForFieldName('type') && (n.childForFieldName('right')?.type ?? 'none') === 'none') continue;
            const names = set.filter(a => SELF_RECEIVERS.has(a.childForFieldName('object')?.text ?? '')).map(a => a.childForFieldName('attribute')?.text);
            if (n.type === 'assignment' && target.type === 'identifier') names.push(pythonAttribute(n, owner.node)?.name.text);
            for (const name of names) {
                if (!name) continue;
                const type = memberTypesOf(owner.name).get(name);
                (attributes[owner.name.toLowerCase()] ??= {})[name] = type ? attributeType(type) : null;
            }
        }

        // Second pass: Extract Relations (Calls, Inheritance, Imports)
        for (const match of matches) {
            for (const capture of match.captures) {
                const cName = capture.name;
                const node = capture.node;

                // Determine context (fromQName) by walking up the AST
                let fromQName = canonicalFilePath;
                let current: Parser.SyntaxNode | null = parentOf(node);
                while (current) {
                    if (nodeToSymbolMap.has(current.id)) {
                        fromQName = nodeToSymbolMap.get(current.id)!;
                        break;
                    }
                    current = parentOf(current);
                }
                const callerNode = current;

                if (cName === 'new.expr') {
                    const written = match.captures.find(c => c.name === 'new.name')?.node;
                    const owner = callerNode ? ownerOf(callerNode) : undefined;
                    const isBase = !written && /^(?:super|:\s*base)\b/.test(node.text);
                    const created = isBase ? undefined : provider.createdType ? provider.createdType(node, written, normalizedFilePath) : written?.text;
                    let type = typeof created === 'object' ? created.type : created;
                    // PHP `new self()`, `new static()`, `new parent()`.
                    const relative = provider.languageName === 'php' ? type?.toLowerCase() : undefined;
                    if (relative === 'self' || relative === 'static') type = owner?.name;
                    else if (isBase || relative === 'parent') type = owner?.node && baseTypeNames(owner.node)[0];
                    if (!type || inErrorRegion(node) && fromQName === canonicalFilePath) continue;
                    edges.push({ from_qname: fromQName, to_qname: type, edge_type: 'calls', dynamic: false, call_site_line: node.startPosition.row + 1, constructs: typeof created === 'object' ? created.packages : true });
                } else if (cName.endsWith('.expr')) {
                    // Call expression
                    const prefix = cName.split('.')[0];
                    const nameCapture = match.captures.find(c => c.name === `${prefix}.name`);
                    let targetNode = nameCapture?.node;
                    let targetName = targetNode?.text;

                    if (!targetName) {
                        const funcNode = node.childForFieldName('function') || node.childForFieldName('name') || node;
                        targetNode = funcNode.descendantsOfType('identifier')[0] || funcNode;
                        targetName = targetNode.text;
                    }

                    // P8-2: resolve intra-file calls to fully qualified names.
                    // A bare call resolves through the caller's scopes. A call
                    // through `self`/`this` (or a Go method's receiver) resolves
                    // to the caller's own type. Any other qualified call keeps its
                    // qualifier, `util.Format` or `Config.configure`, for the
                    // update pipeline to resolve against the file's imports;
                    // resolving it here to a same-named local function would
                    // fabricate a wrong edge. Lookups are lowercased because
                    // localSymbolMap keys come from canonical (lowercase) qnames.
                    // A call outside any definition, inside a region the grammar could
                    // not parse, is usually a misread declaration (Kotlin's
                    // `: Builder<Builder> {` header read as a call with a lambda).
                    if (fromQName === canonicalFilePath && inErrorRegion(node)) continue;
                    const callee = splitCallee(targetName, targetNode);
                    // A function used as a value, not called.
                    const onlyProperty = prefix === 'attr';
                    const handedOver = prefix === 'ref' || onlyProperty;
                    if (onlyProperty) {
                        // The callee of a call, and what `ref` has already.
                        const attribute = parentOf(node), parent = attribute && parentOf(attribute);
                        if ((parent?.type === 'call' && parent.childForFieldName('function')?.id === attribute!.id) || matchedValues.has(node.id)) continue;
                    }
                    if (handedOver && (node.parent?.type === 'argument_list' && node.parent.parent?.type === 'class_definition' || SELF_RECEIVERS.has(callee.name))) continue;
                    // `super().m()`: the call to `super` itself is not a call to anything indexed.
                    if (provider.languageName === 'python' && callee.qualifier === undefined && callee.name === 'super') continue;
                    // C/C++ `INIT(x)`, `REQUIRE_OPEN(db)`: a macro, which is not
                    // indexed. Names are matched without case, so it would
                    // otherwise resolve to a function `Init`.
                    if (MACRO_CALL_LANGUAGES.has(provider.languageName) && callee.qualifier === undefined && /^[A-Z][A-Z0-9_]+$/.test(callee.name)) continue;
                    let localTarget: string | undefined;
                    let toQName = targetName;
                    let freeFallback: string | undefined;
                    let localReceiver = false, aliased = false, asWritten: string | undefined;
                    let importedFrom: ImportedName | undefined;
                    if (callee.qualifier === undefined) {
                        if (!isReceiverQualifiedCall(targetNode)) {
                            localTarget = sameSpelling(resolveLocal(callee.name.toLowerCase(), fromQName), callee.name);
                            // Python: a parameter, a local or a module variable of that name is the value
                            // it holds; a nested def has its own node and was found above.
                            // A function of the file that a parameter or local of the caller hides is not what is called.
                            if (provider.languageName === 'python') {
                                // `lambda f: f()`, `[run for run in xs]`
                                if (boundByExpression(node, callee.name)) continue;
                                const ownDef = localTarget !== undefined && (localTarget.startsWith(`${fromQName}.`) || (callerNode !== null && ownDefsOf(callerNode).has(callee.name)));
                                if (callerNode && boundNamesOf(callerNode).has(callee.name) && !ownDef) continue;
                                // A closure sees the parameters and locals of the functions around it.
                                let hidden = false;
                                for (let fn = callerNode ? enclosingFunction(callerNode.parent) : null; fn; fn = enclosingFunction(fn.parent)) {
                                    if (!ownDef && boundNamesOf(fn).has(callee.name) && !ownDefsOf(fn).has(callee.name)) { hidden = true; break; }
                                }
                                if (hidden) continue;
                                if (!localTarget && moduleBound.has(callee.name)) continue;
                            }
                            // Java `shared()` in a subclass: an inherited member.
                            const owner = callerNode ? ownerOf(callerNode) : undefined;
                            if (!localTarget) importedFrom = importedByName?.get(provider.languageName === 'php' ? callee.name.toLowerCase() : callee.name);
                            if (!localTarget && provider.implicitMemberCalls && owner?.name) {
                                toQName = `${owner.name}.${callee.name}`;
                                freeFallback = callee.name;
                            }
                        }
                    } else {
                        let qualifier = normalizeQualifier(callee.qualifier);
                        const originalQualifier = qualifier;
                        const receiverVar = callerNode ? provider.receiverName?.(callerNode) : undefined;
                        const owner = callerNode ? ownerOf(callerNode) : undefined;
                        const isSelf = (q: string) => SELF_RECEIVERS.has(q) || q === receiverVar;
                        // A local named like a Go receiver (`for _, r := range r.Repos`) shadows
                        // it. `self` reassigned in Python's `__new__` is still an instance of
                        // the class, so the self/this keywords are never shadowed.
                        const shadowed = !!callerNode && qualifier === receiverVar && !SELF_RECEIVERS.has(qualifier)
                            && localTypesOf(callerNode).has(qualifier);
                        if (isStaticSelfReceiver(targetNode)) qualifier = 'self';
                        if (isSelf(qualifier) && !shadowed) {
                            localTarget = sameSpelling(resolveOwnMember(callee.name.toLowerCase(), fromQName), callee.name);
                            // Not defined on the caller's own type here: it may be
                            // inherited, or defined in another file of a Go package.
                            if (owner?.name) qualifier = owner.name;
                        } else if ((/^super(\(.*\))?$/s.test(qualifier) || isSuperReceiver(targetNode)) && !shadowed) {
                            qualifier = (owner?.node && baseTypeNames(owner.node)[0]) || qualifier;
                        } else {
                            // `xs[0].m()`, `cs.get(0).m()`: the collection's element type.
                            const accessed = elementAccessBase(qualifier);
                            if (callerNode && accessed) {
                                const raw = rawTypeOfText(accessed, callerNode, owner?.name, receiverVar);
                                // Of a map only what is looked up by a key: `m.first()` is an entry, if anything.
                                const element = raw ? elementType(raw) ?? (/(?:\]|\.(?:get|pop)\([^()]+\))$/.test(qualifier) ? mapValueType(raw) : undefined) : undefined;
                                if (element) qualifier = element;
                            }
                            // A parameter, a local, or (where `foo` means `this.foo`) a field.
                            if (callerNode && /^[\w$]+$/.test(qualifier)) {
                                // Python: a function inside another also sees the outer one's names.
                                const scope = provider.languageName === 'python' ? localScope(node, callerNode, qualifier) ?? callerNode : callerNode;
                                const here = provider.languageName === 'python' && (scope === 'expression' || scope.id === callerNode.id) ? typeAtCall(node, callerNode, qualifier) : undefined;
                                if (here) qualifier = here;
                                else if (scope !== 'expression') qualifier = parameterTypes(scope).get(qualifier)
                                    ?? localTypesOf(scope).get(qualifier)
                                    ?? (provider.implicitMemberCalls && owner ? memberTypesOf(owner.name).get(qualifier) : undefined)
                                    ?? qualifier;
                                // Python `R = TypeVar("R", bound=Repo)`: a parameter `r: R` is a Repo.
                                qualifier = typeVarBounds.get(qualifier) ?? qualifier;
                                // `c = m.Client()` with `import pkg.mod as m`: the class is in `pkg.mod`.
                                const written = qualifier !== originalQualifier && /^((?!_*[A-Z])\w+)\.((?:\w+\.)*_*[A-Z]\w*)$/.exec(qualifier);
                                const module = written && provider.languageName === 'python' && scope !== 'expression' ? aliasedModule(written[1], scope) : undefined;
                                if (written && module) qualifier = `${module}.${written[2]}`;
                            }
                            // Python `import analyze as A`: `A.load()` calls `analyze.load`.
                            // Not for a name that stands for a type found above: `x: Loader` is a Loader, not an alias `Loader`.
                            const imported = qualifier === originalQualifier && /^[\w$]+$/.test(qualifier) ? aliasedModule(qualifier, callerNode) : undefined;
                            if (imported) { qualifier = imported; aliased = true; }
                            // Python: a name that the caller, or a function around it, binds is neither a module nor a module variable.
                            else if (provider.languageName === 'python' && qualifier === originalQualifier && /^[A-Za-z_]\w*$/.test(qualifier)) {
                                localReceiver = localScope(node, callerNode, qualifier) !== undefined;
                            }
                            // Java `make().configure()`: a bare call in a chain is `this.make()`.
                            if (provider.implicitMemberCalls && owner && /^[\w$]+\(.*\)$/s.test(qualifier)) {
                                qualifier = `${owner.name}.${qualifier}`;
                            }
                            // `self.client.configure()`: the attribute's type. A call
                            // on self (`self.make().run()`) is the owner's method. An
                            // attribute of unknown type stays `self.<attr>`, which is
                            // never mistaken for a module of the same name.
                            const head = qualifier.split('.')[0];
                            if (head !== qualifier && isSelf(head)) {
                                const rest = qualifier.slice(head.length + 1);
                                qualifier = rest.endsWith(')')
                                    ? `${owner?.name ?? 'self'}.${rest}`
                                    : (owner && /^[\w$]+$/.test(rest) ? memberTypesOf(owner.name).get(rest) : undefined) ?? `self.${rest}`;
                                // `self.x = m.Client()`: `m` is an alias where the attribute is set, whatever this method calls `m`.
                                if (provider.languageName === 'python') qualifier = attributeType(qualifier);
                            }
                        }
                        toQName = `${qualifier}.${callee.name}`;
                        if (aliased || qualifier === originalQualifier) asWritten = qualifier;
                    }
                    edges.push({
                        from_qname: fromQName,
                        to_qname: localTarget ?? toQName,
                        edge_type: handedOver ? 'dynamic_calls' : 'calls',
                        dynamic: handedOver || localTarget === undefined,
                        call_site_line: node.startPosition.row + 1,
                        ...(freeFallback && !localTarget ? { free_fallback: freeFallback } : {}),
                        ...(importedFrom ? { imported_from: importedFrom } : {}),
                        ...(onlyProperty ? { only_property: true } : {}),
                        ...(localReceiver && !localTarget ? { local_receiver: true } : {}),
                    });
                    if (handedOver && callee.qualifier === undefined && !localTarget) bareValues.push(edges[edges.length - 1]);
                    if (provider.languageName === 'python' && asWritten && !localTarget && !localReceiver && /^\.*\w+(?:\.\w+)*$/.test(asWritten)) {
                        const head = asWritten.split('.')[0];
                        if (aliased || !localScope(node, callerNode, head)) throughVariable.push({ edge: edges[edges.length - 1], qualifier: asWritten, aliased });
                    }
                } else if (cName.includes('relation') || cName.includes('import')) {
                    // Import or OOP Relation
                    if (cName.startsWith('import')) {
                        // `mod x { … }` in Rust carries its whole body: only its name counts.
                        const text = (node.type === 'mod_item' ? node.childForFieldName('name') ?? node : node).text;
                        for (const word of text.toLowerCase().match(/[\p{L}\p{N}_$-]+/gu) ?? []) { if (!IMPORT_KEYWORDS.has(word)) importWords.add(word); }
                    }
                    if (provider.resolveImport) {
                        provider.resolveImport(node, fromQName, edges, cName, normalizedFilePath, version);
                    }
                }
            }
        }

        // A bare name used as a value is a function of another file only when it is imported from there:
        // `key=max` is the builtin, though an imported file has a `max`.
        const importedNames = new Set(edges.flatMap(e => e.edge_type === 'depends_on' ? e.imported_names ?? [] : []));
        if (bareValues.length > 0 && !importedNames.has('*')) {
            const foreign = new Set(bareValues.filter(e => !importedNames.has(e.to_qname)));
            if (foreign.size > 0) edges.splice(0, edges.length, ...edges.filter(e => !foreign.has(e)));
        }

        // Where the name comes from is known once every import has been read.
        for (const { edge, qualifier, aliased } of throughVariable) {
            const [head, ...rest] = qualifier.split('.');
            if (!aliased && moduleOwn.has(head)) {
                if (rest.length === 0 && Object.prototype.hasOwnProperty.call(moduleVars, head)) edge.module_var = [canonicalFilePath];
                continue;
            }
            const sources = edges.filter(e => e.edge_type === 'depends_on' && e.imported_names?.some(n => n === head || n === '*')).map(e => e.to_qname);
            if (rest.length > 0) edge.module_var = [];
            else if (sources.length > 0) edge.module_var = [...new Set(sources)];
        }

        // P8-1: Language-specific test-spec extraction (behavioral contracts).
        let testSpecs: TestSpec[] | undefined;
        if (provider.extractTestSpecs) {
            try {
                testSpecs = provider.extractTestSpecs(tree.rootNode, normalizedFilePath, canonicalFilePath);
            } catch (err) {
                // Test-spec extraction is best-effort; never fail the whole parse over it.
                testSpecs = undefined;
            }
        }
        return {
            nodes, edges,
            ...(testSpecs && testSpecs.length > 0 ? { testSpecs } : {}),
            ...(importWords.size > 0 ? { importWords: [...importWords] } : {}),
            ...(Object.keys(moduleVars).length > 0 ? { moduleVars } : {}),
            ...(Object.keys(attributes).length > 0 ? { attributes } : {}),
            ...(PACKAGE_LANGUAGES.has(provider.languageName) ? { packages: declaredPackages(tree.rootNode) } : {}),
        };
    }

}
