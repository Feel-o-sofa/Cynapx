/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/** Embedding code decides the vectors, which are checked on their own. */
const NOT_INDEXING = /^embedding-/;

/**
 * Identifies the code that builds an index: the indexer's sources, the schema
 * and the installed parser versions. An index with another fingerprint is
 * rebuilt. The package version cannot tell, because every commit between two
 * releases carries the same one.
 *
 * Line endings are ignored, so a checkout gives the same value on every
 * system. Returns undefined when the sources are not installed (release
 * archive, npm package, Docker image); there the version decides.
 */
export function computeIndexFingerprint(root: string): string | undefined {
    const indexer = path.join(root, 'src', 'indexer');
    if (!fs.existsSync(indexer)) return undefined;

    const files = [path.join(root, 'schema', 'schema.sql')];
    const collect = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (NOT_INDEXING.test(entry.name)) continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) collect(full);
            else files.push(full);
        }
    };
    collect(indexer);

    const hash = crypto.createHash('sha256');
    const named = files.map(f => ({ name: path.relative(root, f).replace(/\\/g, '/'), file: f }));
    for (const { name, file } of named.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        hash.update(`${name}\0${fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')}\0`);
    }
    const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
    for (const [name, entry] of Object.entries<{ version?: string }>(lock.packages ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))) {
        if (/^node_modules\/(tree-sitter|typescript$)/.test(name)) hash.update(`${name}@${entry.version}\0`);
    }
    return hash.digest('hex').slice(0, 16);
}

let cached: { value: string | undefined } | undefined;

/** The fingerprint of this installation; undefined when it cannot be told. */
export function getIndexFingerprint(): string | undefined {
    if (!cached) {
        try {
            cached = { value: computeIndexFingerprint(path.resolve(__dirname, '..', '..')) };
        } catch {
            cached = { value: undefined };
        }
    }
    return cached.value;
}
