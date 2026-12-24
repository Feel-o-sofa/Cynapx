/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import * as fs from 'fs';

/** Longer than a clock tick of any common file system (FAT: 2 s). */
const SETTLED_MS = 2000;
let unsettled = 0;

/**
 * What a cache of a file's or folder's content compares: the same stamp means the same content.
 * Two writes within one clock tick leave the same modification time, so the stamp of something
 * modified just now is never the same twice: it is read again until the time has passed.
 * Take the stamp before reading. Undefined when there is nothing at the path.
 */
export function fileStamp(target: string): string | undefined {
    let stat: fs.Stats | undefined;
    try { stat = fs.statSync(target, { throwIfNoEntry: false }); } catch { return undefined; }
    if (!stat) return undefined;
    // A time in the future (a clock that is off) never settles either.
    return Date.now() - stat.mtimeMs > SETTLED_MS ? `${stat.mtimeMs}/${stat.size}` : `unsettled ${++unsettled}`;
}
