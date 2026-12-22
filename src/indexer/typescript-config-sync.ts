/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import SQLiteDatabase from 'better-sqlite3';
import * as fs from 'fs';
import * as path from 'path';
import { toCanonical } from '../utils/paths';
import { TS_EXTENSIONS } from './typescript-names';
import { readConfigResolution } from './typescript-config';
import { FileChangeEvent } from './types';

/**
 * Which TypeScript and JavaScript files have to be resolved again when a
 * tsconfig.json or jsconfig.json is added, changed or deleted: their imports
 * depend on the config's `paths` and `baseUrl`, and nothing in the files
 * themselves changed.
 *
 * A config's module resolution settings are kept as a fingerprint (see
 * readConfigResolution), in index_metadata under `tsconfig:<canonical path>`.
 * A change only matters when the fingerprint differs, so editing `strict` or
 * `target` reads no file again, while a config seen for the first time, or
 * one whose old fingerprint is not known, always counts as changed.
 */
const KEY_PREFIX = 'tsconfig:';

interface Record_ { fingerprint: string; links: string[] }

export interface ConfigChange {
    /** Canonical path of the config file. */
    config: string;
    /** The settings now; null for a deleted config. */
    now: Record_ | null;
    changed: boolean;
}

const isConfigName = (file: string) => /^(ts|js)config.*\.json$/i.test(path.basename(file));
/** The only names a file's nearest config can have (TypeScriptConfigs.nearestConfig). */
const isEntryConfig = (file: string) => /^(ts|js)config\.json$/i.test(path.basename(file));

function storedConfigs(db: SQLiteDatabase.Database): Map<string, Record_> {
    const stored = new Map<string, Record_>();
    for (const row of db.prepare("SELECT key, value FROM index_metadata WHERE key LIKE 'tsconfig:%'").all() as { key: string; value: string }[]) {
        try { stored.set(row.key.slice(KEY_PREFIX.length), JSON.parse(row.value)); } catch { /* an unreadable record counts as unknown */ }
    }
    return stored;
}

/** The configs among a batch's files, with whether their module resolution settings differ from what the index knew. */
export function readConfigChanges(db: SQLiteDatabase.Database, events: FileChangeEvent[], rebuilding = false): ConfigChange[] {
    // A rebuild forgets what was stored (clearIndex), so nothing counts as known.
    const stored = rebuilding ? new Map<string, Record_>() : storedConfigs(db);
    // A file some config extends or references (`base.json`) counts as a config too.
    const linked = new Set([...stored.values()].flatMap(r => r.links));
    const changes: ConfigChange[] = [];
    for (const event of events) {
        const config = toCanonical(event.file_path);
        if (!isConfigName(event.file_path) && !linked.has(config)) continue;
        const now = event.event === 'DELETE' || !fs.existsSync(event.file_path) ? null : readConfigResolution(event.file_path);
        const before = stored.get(config);
        const unchanged = now !== null && before !== undefined && before.fingerprint === now.fingerprint;
        changes.push({ config, now: now && { ...now, links: now.links.map(toCanonical) }, changed: !unchanged });
        // The files it extends or references, to any depth, are configs too, whatever they are called.
        if (now) {
            const seen = new Set(changes.map(c => c.config));
            for (const queue = [...now.links]; queue.length > 0;) {
                const link = queue.pop()!;
                const key = toCanonical(link);
                if (seen.has(key) || stored.has(key) || !fs.existsSync(link)) continue;
                seen.add(key);
                const read = readConfigResolution(link);
                changes.push({ config: key, now: { ...read, links: read.links.map(toCanonical) }, changed: false });
                queue.push(...read.links);
            }
        }
    }
    return changes;
}

/**
 * The indexed TypeScript and JavaScript files to resolve again: those whose
 * nearest config folder is one of a changed config, or of a config that
 * extends or references a changed one (found through the stored links, to any
 * depth). A file under a nested config of its own is left alone unless that
 * config is affected.
 */
export function filesAffectedByConfigs(db: SQLiteDatabase.Database, changes: ConfigChange[]): Array<{ file_path: string; commit: string }> {
    const changed = changes.filter(c => c.changed);
    if (changed.length === 0) return [];
    const stored = storedConfigs(db);
    const affected = new Set(changed.map(c => c.config));
    for (let grew = true; grew;) {
        grew = false;
        for (const [config, record] of stored) {
            if (!affected.has(config) && record.links.some(l => affected.has(l))) { affected.add(config); grew = true; }
        }
    }
    const dirOf = (config: string) => config.slice(0, config.lastIndexOf('/'));
    const known = new Set([...stored.keys(), ...changes.filter(c => c.now).map(c => c.config)].filter(isEntryConfig).map(dirOf));
    const affectedDirs = new Set([...affected].filter(isEntryConfig).map(dirOf));
    const nearest = (file: string): string | undefined => {
        for (let dir = dirOf(file); dir.length > 0; dir = dir.slice(0, Math.max(0, dir.lastIndexOf('/')))) {
            if (known.has(dir) || affectedDirs.has(dir)) return dir;
        }
        return undefined;
    };
    const files: Array<{ file_path: string; commit: string }> = [];
    const byDir = db.prepare("SELECT qualified_name, file_path, last_updated_commit FROM nodes WHERE symbol_type = 'file' AND qualified_name LIKE ? ESCAPE '\\'");
    for (const dir of affectedDirs) {
        const pattern = `${dir.replace(/[\\%_]/g, m => `\\${m}`)}/%`;
        for (const row of byDir.all(pattern) as { qualified_name: string; file_path: string; last_updated_commit: string }[]) {
            const dirOfFile = nearest(row.qualified_name);
            if (dirOfFile !== undefined && affectedDirs.has(dirOfFile) && TS_EXTENSIONS.some(e => row.file_path.endsWith(e))) {
                files.push({ file_path: row.file_path, commit: row.last_updated_commit });
            }
        }
    }
    return files;
}

/** Remembers the settings of the configs of a batch (inside the batch's transaction). */
export function recordConfigChanges(db: SQLiteDatabase.Database, changes: ConfigChange[]): void {
    for (const { config, now } of changes) {
        if (now) db.prepare('INSERT OR REPLACE INTO index_metadata (key, value) VALUES (?, ?)').run(KEY_PREFIX + config, JSON.stringify(now));
        else db.prepare('DELETE FROM index_metadata WHERE key = ?').run(KEY_PREFIX + config);
    }
}
