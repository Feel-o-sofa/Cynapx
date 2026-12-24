/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import * as fs from 'fs';

const PAUSE_MS = 100;

/**
 * Deletes a folder and waits while Windows still holds something in it, which it does for
 * seconds after a process has ended. `fs.rmSync` has `maxRetries` and `retryDelay` for that,
 * but does not wait between its tries (Node 22: 30 tries of 200 ms are over after 2 ms).
 */
export function removeFolder(dir: string, waitMs = 10_000): void {
    const end = Date.now() + waitMs;
    for (;;) {
        try {
            fs.rmSync(dir, { recursive: true, force: true });
            return;
        } catch (error) {
            if (!/^(EBUSY|EPERM|ENOTEMPTY|EACCES|EMFILE|ENFILE)$/.test((error as NodeJS.ErrnoException).code ?? '') || Date.now() >= end) throw error;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, PAUSE_MS);
    }
}
