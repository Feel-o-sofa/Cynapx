/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */

const CONSTRUCTOR_NAMES = new Set(['constructor', '__init__', '__construct', '_init']);

/**
 * Whether a member's name is the one its language gives to constructors. Java,
 * C# and C++ name theirs after the class; stored names have lost their case, so
 * `Local.local` alone does not tell a constructor from a method.
 */
export function isConstructorName(name: string): boolean {
    return CONSTRUCTOR_NAMES.has(name.toLowerCase());
}
