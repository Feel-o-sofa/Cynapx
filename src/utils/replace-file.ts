/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import * as fs from 'fs';

const RETRY_MS = 20;
const MAX_RETRIES = 500;

/**
 * Renames `from` to `to`, so that a reader of `to` sees the old or the new file
 * and never half of one. Windows refuses that while another process has either
 * file open, if only for a moment; the rename is tried again then.
 */
export function replaceFile(from: string, to: string): void {
    for (let retry = 0; ; retry++) {
        try {
            fs.renameSync(from, to);
            return;
        } catch (err: any) {
            if (retry === MAX_RETRIES || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RETRY_MS);
        }
    }
}
