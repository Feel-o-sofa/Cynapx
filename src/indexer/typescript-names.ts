/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 *
 * What a TypeScript or JavaScript declaration is called in the graph.
 *
 * A name is the path of named declarations around it (`Outer.inner`,
 * `Class.method`, `Namespace.fn`), read from the syntax tree. Two nodes with
 * one name are stored as one, with the edges of both, so a function nested in
 * `a` must not be called the same as one nested in `b`.
 */
import * as ts from 'typescript';

export const TS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const JS_FILE = /\.[cm]?jsx?$/;

/**
 * Wrappers whose result is the function they are given: `const Card = memo(() => ...)`,
 * `const save = useCallback(() => ..., [])`, `const search = debounce(q => ..., 300)`.
 * Not `useMemo`, whose result is what the function returns.
 */
const FUNCTION_WRAPPERS = new Set(['memo', 'forwardRef', 'useCallback', 'useEffectEvent', 'debounce', 'throttle', 'once']);

type FunctionValue = ts.ArrowFunction | ts.FunctionExpression;

function isFunctionValue(node: ts.Node): node is FunctionValue {
    return ts.isArrowFunction(node) || ts.isFunctionExpression(node);
}

/** The parts of an expression that do not change which function it is. */
function isTransparent(node: ts.Node): boolean {
    return ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)
        || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node);
}

function isFunctionWrapper(node: ts.Node): node is ts.CallExpression {
    if (!ts.isCallExpression(node)) return false;
    const callee = ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression;
    return ts.isIdentifier(callee) && FUNCTION_WRAPPERS.has(callee.text);
}

/** The function an initializer or assigned value is, if it is one. */
export function functionValueOf(value: ts.Expression | undefined): FunctionValue | undefined {
    let node: ts.Node | undefined = value;
    while (node) {
        if (isFunctionValue(node)) return node;
        if (isTransparent(node)) node = (node as ts.ParenthesizedExpression).expression;
        else if (isFunctionWrapper(node)) node = node.arguments[0];
        else return undefined;
    }
    return undefined;
}

/**
 * Where a plain JavaScript file assigns a member: `exports.run = ...`,
 * `module.exports = ...`, `Client.prototype.run = ...`, `this.run = ...`.
 * The path of the member; empty for `module.exports` itself.
 */
function assignedMember(node: ts.Node): string[] | undefined {
    if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return undefined;
    if (!JS_FILE.test(node.getSourceFile().fileName)) return undefined;
    const path: string[] = [];
    let left: ts.Expression = node.left;
    while (ts.isPropertyAccessExpression(left)) {
        path.unshift(left.name.text);
        left = left.expression;
    }
    if (left.kind === ts.SyntaxKind.ThisKeyword) return path.length === 1 ? path : undefined;
    if (!ts.isIdentifier(left)) return undefined;
    if (left.text === 'exports') return path.length === 1 ? path : undefined;
    if (left.text === 'module' && path[0] === 'exports') return path.length <= 2 ? path.slice(1) : undefined;
    if (path.length === 2 && path[0] === 'prototype') return [left.text, path[1]];
    return undefined;
}

function nameText(name: ts.Node | undefined): string | undefined {
    if (!name) return undefined;
    if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) return name.text;
    if (ts.isComputedPropertyName(name)) return name.getText();
    return undefined; // a destructuring pattern
}

/** The name segments `node` adds to what is declared in it. */
function segmentsOf(node: ts.Node): string[] {
    const assigned = assignedMember(node);
    if (assigned) return assigned;
    if (ts.isModuleDeclaration(node)) return ts.isIdentifier(node.name) && node.name.text !== 'global' ? [node.name.text] : [];
    if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) return [nameText(node.name) ?? 'default'];
    if (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node)
        || ts.isMethodDeclaration(node) || ts.isMethodSignature(node) || ts.isPropertySignature(node)
        || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)
        || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node)) {
        const name = nameText(node.name);
        return name === undefined ? [] : [name];
    }
    return [];
}

/** `this.run = ...` in JavaScript: a member of the class (see assignedMember), wherever it is assigned. */
function assignsOwnMember(node: ts.Node): boolean {
    return ts.isBinaryExpression(node) && ts.isPropertyAccessExpression(node.left)
        && node.left.expression.kind === ts.SyntaxKind.ThisKeyword && assignedMember(node) !== undefined;
}

/** `Outer.inner`: a declaration's name within its file. */
export function declarationName(declaration: ts.Node, symbolName: string): string {
    let own = segmentsOf(declaration);
    // JavaScript binds `exports.run = ...` to its left side.
    let node: ts.Node = declaration;
    if (ts.isPropertyAccessExpression(node) && ts.isBinaryExpression(node.parent) && node.parent.left === node) {
        node = node.parent;
        own = assignedMember(node) ?? [];
    }
    if (ts.isConstructorDeclaration(node)) own = ['constructor'];
    if (own.length === 0) own = [symbolName === 'export=' || symbolName === '' ? 'default' : symbolName];
    const path = [...own];
    // A function local to a constructor is not a member of the class; `this.run = ...` in it is.
    let member = assignsOwnMember(node);
    for (let parent = node.parent; parent && !ts.isSourceFile(parent); parent = parent.parent) {
        if (ts.isConstructorDeclaration(parent)) {
            if (!member) path.unshift('constructor');
            member = false;
        } else {
            path.unshift(...segmentsOf(parent));
            member = member || assignsOwnMember(parent);
        }
    }
    return path.join('.');
}

/** Whether a function without a name lies between the node and its file. */
function inAnonymousFunction(node: ts.Node): boolean {
    for (let parent = node.parent; parent && !ts.isSourceFile(parent); parent = parent.parent) {
        if (isFunctionValue(parent) && !functionOwner(parent)) return true;
    }
    return false;
}

/** Whether an object literal is the value of a module-level variable or of `module.exports`. */
function isModuleObject(literal: ts.Node): boolean {
    let node = literal.parent;
    while (isTransparent(node)) node = node.parent;
    if (ts.isPropertyAssignment(node)) return isModuleObject(node.parent);
    if (assignedMember(node)) return ts.isExpressionStatement(node.parent) && ts.isSourceFile(node.parent.parent);
    return ts.isVariableDeclaration(node) && ts.isVariableStatement(node.parent.parent)
        && (ts.isSourceFile(node.parent.parent.parent) || ts.isModuleBlock(node.parent.parent.parent));
}

/** The function a literal is the returned value of (`return { ... }` or `() => ({ ... })`), if it is the only literal that function returns. */
function returnedBy(literal: ts.ObjectLiteralExpression): ts.SignatureDeclaration | undefined {
    let node: ts.Node = literal.parent;
    while (isTransparent(node)) node = node.parent;
    let fn: ts.Node | undefined;
    if (ts.isReturnStatement(node)) {
        for (fn = node.parent; fn && !ts.isFunctionLike(fn); fn = fn.parent);
    } else if (ts.isArrowFunction(node)) {
        fn = node;
    }
    const body = fn && ts.isFunctionLike(fn) ? (fn as ts.FunctionLikeDeclaration).body : undefined;
    if (!fn || !ts.isFunctionLike(fn) || !body) return undefined;
    // Two different literals returned (`return a ? { run() {} } : { run() {} }`) would share their members' names.
    let literals = 0;
    const count = (n: ts.Node): void => {
        if (n !== fn && ts.isFunctionLike(n)) return;
        if (ts.isReturnStatement(n) && n.expression) {
            let value: ts.Node = n.expression;
            while (isTransparent(value)) value = (value as ts.ParenthesizedExpression).expression;
            if (ts.isObjectLiteralExpression(value)) literals++;
        }
        ts.forEachChild(n, count);
    };
    if (ts.isBlock(body)) ts.forEachChild(body, count);
    return literals <= 1 ? fn : undefined;
}

/**
 * Whether a literal is what a named function returns: `function createView() { return { show: () => ... } }`.
 * Its members are used through the returned value (`view.show()`), and are
 * named after the function.
 */
function isReturnedObject(literal: ts.ObjectLiteralExpression): boolean {
    const fn = returnedBy(literal);
    if (!fn) return false;
    if (ts.isFunctionDeclaration(fn)) return !!fn.name;
    if (ts.isMethodDeclaration(fn)) return true;
    return (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && !!functionOwner(fn);
}

/**
 * The declaration that gives a function value its name: `const run = () => ...`,
 * a class property, a member of a module-level object, `export default () => ...`,
 * or a JavaScript member assignment. Such a function is a symbol like any other.
 * A callback has no name and belongs to the symbol around it. So does what is
 * declared inside a callback: two `it()` blocks may both have a `const run`.
 */
export function functionOwner(fn: FunctionValue): ts.Node | undefined {
    let owner: ts.Node = fn.parent;
    // Only the first argument: `emitter.once('ready', () => ...)` wraps nothing.
    for (let inner: ts.Node = fn; isTransparent(owner) || (isFunctionWrapper(owner) && owner.arguments[0] === inner); inner = owner, owner = owner.parent);
    const named = (ts.isVariableDeclaration(owner) && ts.isIdentifier(owner.name))
        || ts.isPropertyDeclaration(owner)
        || (ts.isPropertyAssignment(owner) && (isModuleObject(owner.parent) || (ts.isObjectLiteralExpression(owner.parent) && isReturnedObject(owner.parent))))
        || (ts.isExportAssignment(owner) && !owner.isExportEquals)
        || assignedMember(owner) !== undefined;
    if (!named || inAnonymousFunction(owner)) return undefined;
    return owner;
}

/**
 * A method that an interface or `type T = { ... }` asks for: `run(): void`, or the same written as a
 * property, `run: () => void`, `run?: () => void`, `run: (() => void) | undefined`.
 */
export function isDeclaredMethod(node: ts.Node): node is ts.MethodSignature | ts.PropertySignature {
    if (ts.isMethodSignature(node)) return true;
    if (!ts.isPropertySignature(node) || !node.type) return false;
    if (!ts.isInterfaceDeclaration(node.parent) && !(ts.isTypeLiteralNode(node.parent) && ts.isTypeAliasDeclaration(node.parent.parent))) return false;
    const isNothing = (t: ts.TypeNode) => t.kind === ts.SyntaxKind.UndefinedKeyword || (ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword);
    const isFunction = (t: ts.TypeNode): boolean => ts.isFunctionTypeNode(t) || (ts.isParenthesizedTypeNode(t) && isFunction(t.type))
        || (ts.isUnionTypeNode(t) && t.types.some(isFunction) && t.types.every(u => isFunction(u) || isNothing(u)));
    return isFunction(node.type);
}

/** The function a declaration defines by its value, when that makes it a symbol. */
export function definedFunction(node: ts.Node): FunctionValue | undefined {
    let value: ts.Expression | undefined;
    if (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node)) value = node.initializer;
    else if (ts.isExportAssignment(node)) value = node.expression;
    else if (ts.isBinaryExpression(node)) value = node.right;
    const fn = functionValueOf(value);
    return fn && functionOwner(fn) === node ? fn : undefined;
}

/**
 * The declared type of a module-level object literal held by a variable:
 * `const d: T = { run() {} }`, `{ ... } satisfies T`, `{ ... } as T`. Such an
 * object is used through `T`, so its members implement `T`'s. Only a plain
 * type name counts (`as const`, `unknown` and inline types do not), and only an
 * object with a function in it: `const config: Config = { port: 1 }` is data.
 */
export function typedObjectType(declaration: ts.VariableDeclaration): ts.TypeReferenceNode | undefined {
    if (!ts.isIdentifier(declaration.name) || !ts.isVariableStatement(declaration.parent.parent)) return undefined;
    const container = declaration.parent.parent.parent;
    if (!ts.isSourceFile(container) && !ts.isModuleBlock(container)) return undefined;
    let node: ts.Node | undefined = declaration.initializer;
    let asserted: ts.TypeNode | undefined;
    while (node && isTransparent(node)) {
        if (!asserted && (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node))) asserted = node.type;
        node = (node as ts.ParenthesizedExpression).expression;
    }
    if (!node || !ts.isObjectLiteralExpression(node) || !node.properties.some(holdsFunction)) return undefined;
    const type = declaration.type ?? asserted;
    if (!type || !ts.isTypeReferenceNode(type)) return undefined;
    const name = type.typeName.getText();
    return name === 'const' || name === 'unknown' || name === 'any' || name === 'object' || name === 'Record' ? undefined : type;
}

/**
 * The declaration that stands for a constructor or an accessor in the graph. A
 * getter and its setter are one property under one name, so one symbol: the
 * getter (the setter when there is no getter). Of a constructor's overloads it
 * is the one with the body. Undefined for any other node, and for the
 * constructor of a class expression.
 */
export function mainDeclaration(node: ts.Node): ts.ConstructorDeclaration | ts.AccessorDeclaration | undefined {
    if (ts.isConstructorDeclaration(node)) {
        // A class expression is no symbol: nothing would lead to its constructor.
        if (!ts.isClassDeclaration(node.parent)) return undefined;
        const all = node.parent.members.filter(ts.isConstructorDeclaration);
        return all.find(c => c.body) ?? all[0];
    }
    return ts.isAccessor(node) && isMemberOfSymbol(node) ? accessorPair(node)[0] : undefined;
}

/** Whether an accessor belongs to something with a name: a class, an interface, or an object that others reach (see functionOwner). */
function isMemberOfSymbol(node: ts.AccessorDeclaration): boolean {
    const parent: ts.Node = node.parent;
    if (ts.isClassDeclaration(parent) || ts.isInterfaceDeclaration(parent)) return true;
    return ts.isObjectLiteralExpression(parent) && (isModuleObject(parent) || isReturnedObject(parent)) && !inAnonymousFunction(parent);
}

/** The members next to an accessor, itself included. */
function membersAround(node: ts.AccessorDeclaration): readonly ts.Node[] {
    const parent: ts.Node = node.parent;
    if (ts.isObjectLiteralExpression(parent)) return parent.properties;
    return ts.isClassLike(parent) || ts.isInterfaceDeclaration(parent) || ts.isTypeLiteralNode(parent) ? parent.members.filter(m => !ts.isSemicolonClassElement(m)) : [node];
}

/** The getter and the setter of the property an accessor belongs to, the getter first. A static one of the same name has the same name in the graph. */
export function accessorPair(node: ts.AccessorDeclaration): ts.AccessorDeclaration[] {
    const name = nameText(node.name);
    const same = membersAround(node).filter((m): m is ts.AccessorDeclaration => ts.isAccessor(m) && nameText(m.name) === name);
    return [...same.filter(ts.isGetAccessorDeclaration).slice(0, 1), ...same.filter(ts.isSetAccessorDeclaration).slice(0, 1)];
}

/**
 * The first and last node of what a symbol's declaration covers: a getter and its
 * setter written next to each other are shown together. With other members in
 * between it is the main declaration alone: the lines between are not its own.
 */
export function declaredRange(node: ts.Node): [ts.Node, ts.Node] {
    if (!ts.isAccessor(node)) return [node, node];
    const members = membersAround(node), pair = accessorPair(node).sort((a, b) => a.pos - b.pos);
    return pair.length === 2 && members.indexOf(pair[1]) - members.indexOf(pair[0]) === 1 ? [pair[0], pair[1]] : [node, node];
}

function holdsFunction(member: ts.ObjectLiteralElementLike): boolean {
    if (ts.isMethodDeclaration(member) || ts.isAccessor(member)) return true;
    if (!ts.isPropertyAssignment(member)) return false;
    let value: ts.Expression = member.initializer;
    while (isTransparent(value)) value = (value as ts.ParenthesizedExpression).expression;
    return ts.isArrowFunction(value) || ts.isFunctionExpression(value);
}

/** The variable that holds the typed object literal `literal` is a direct member of. */
export function typedObjectOwner(literal: ts.ObjectLiteralExpression): ts.VariableDeclaration | undefined {
    let node: ts.Node = literal.parent;
    while (isTransparent(node)) node = node.parent;
    return ts.isVariableDeclaration(node) && typedObjectType(node) ? node : undefined;
}

/**
 * Whether a declaration is a parameter or variable inside a function that is
 * not itself a symbol. What a call through it runs is not known, and its name
 * says nothing: a parameter `run` is not the file's function `run`.
 */
export function isLocalValue(declaration: ts.Node): boolean {
    // `const { run } = opts`: up from the pattern to what declares it.
    let node = declaration;
    while (ts.isBindingElement(node) || ts.isObjectBindingPattern(node) || ts.isArrayBindingPattern(node)) node = node.parent;
    if (ts.isParameter(node)) return true;
    if (!ts.isVariableDeclaration(node) || definedFunction(node)) return false;
    for (let parent: ts.Node = node.parent; parent && !ts.isSourceFile(parent); parent = parent.parent) {
        if (ts.isFunctionLike(parent)) return true;
    }
    return false;
}
