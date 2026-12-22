/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 *
 * Python call edges on code written as scripts and packages: module aliases,
 * imports found by their path alone, names bound in the caller, package re-exports.
 * Each case has its opposite: an edge that must not be made.
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import { DatabaseManager } from '../src/db/database';
import { NodeRepository } from '../src/db/node-repository';
import { EdgeRepository } from '../src/db/edge-repository';
import { UpdatePipeline } from '../src/indexer/update-pipeline';
import { createDefaultParser } from '../src/indexer/default-parser';
import { toCanonical } from '../src/utils/paths';

let root: string;

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-pycalls-'));
    fs.mkdirSync(path.join(root, '.git'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** Writes the files, indexes them all, and returns the call edges as `caller -> callee`. */
async function calls(files: Record<string, string>): Promise<string[]> {
    const written = Object.entries(files).map(([rel, text]) => {
        const full = path.join(root, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, text);
        return full;
    });
    const manager = new DatabaseManager(':memory:');
    const db = manager.getDb();
    try {
        const pipeline = new UpdatePipeline(db, new NodeRepository(db), new EdgeRepository(db), createDefaultParser());
        (pipeline as any).embeddingManager = { refreshAll: async () => {}, isAvailable: false };
        await pipeline.processBatch(written.map(file_path => ({ event: 'ADD' as const, file_path, commit: 'c' })), 1);
        const prefix = toCanonical(root) + '/';
        const strip = (q: string) => q.startsWith(prefix) ? q.slice(prefix.length) : q;
        return (db.prepare(`SELECT f.qualified_name AS f, t.qualified_name AS t FROM edges e
            JOIN nodes f ON f.id = e.from_id JOIN nodes t ON t.id = e.to_id WHERE e.edge_type = 'calls'`)
            .all() as { f: string; t: string }[]).map(r => `${strip(r.f)} -> ${strip(r.t)}`).sort();
    } finally {
        manager.dispose();
    }
}

describe('module aliases', () => {
    it('follows `import x as y` and `from pkg import mod as y`', async () => {
        const out = await calls({
            'analyze.py': 'def read_any():\n    return 1\n',
            'pkg/__init__.py': '',
            'pkg/config.py': 'def load():\n    return 2\n\nclass Settings:\n    pass\n',
            'main.py': 'import analyze as A\nfrom pkg import config as cfg\n\ndef run():\n    A.read_any()\n    cfg.load()\n    return cfg.Settings()\n',
        });
        expect(out).toContain('main.py#run -> analyze.py#read_any');
        expect(out).toContain('main.py#run -> pkg/config.py#load');
        expect(out).toContain('main.py#run -> pkg/config.py#settings');
    });

    it('does not follow an alias that the function rebinds', async () => {
        const out = await calls({
            'analyze.py': 'def read_any():\n    return 1\n',
            'main.py': 'import analyze as A\n\ndef run(A):\n    return A.read_any()\n\ndef run2():\n    A = make()\n    return A.read_any()\n\ndef make():\n    return None\n',
        });
        expect(out.filter(e => e.includes('analyze.py#read_any'))).toEqual([]);
    });
});

describe('imports found by their path', () => {
    it('finds `from app.services import llm` when exactly one file has that path', async () => {
        const out = await calls({
            'server/app/__init__.py': '',
            'server/app/services/__init__.py': '',
            'server/app/services/llm.py': 'def make():\n    return 1\n',
            'server/tests/test_llm.py': 'from app.services import llm\n\ndef test_make():\n    assert llm.make()\n',
        });
        expect(out).toContain('server/tests/test_llm.py#test_make -> server/app/services/llm.py#make');
    });

    it('takes a plain module name only in a file that edits sys.path', async () => {
        const out = await calls({
            'tools/analyze.py': 'def read_any():\n    return 1\n',
            'spikes/a.py': 'import sys\nsys.path.insert(0, "../tools")\nimport analyze\n\ndef go():\n    return analyze.read_any()\n',
            'spikes/b.py': 'import analyze\n\ndef go():\n    return analyze.read_any()\n',
        });
        expect(out).toContain('spikes/a.py#go -> tools/analyze.py#read_any');
        expect(out.filter(e => e.startsWith('spikes/b.py'))).toEqual([]);
    });

    it('makes no edge when two files have the path', async () => {
        const out = await calls({
            'a/common.py': 'def f():\n    return 1\n',
            'b/common.py': 'def f():\n    return 2\n',
            'spikes/x.py': 'import sys\nsys.path.insert(0, "..")\nimport common\n\ndef go():\n    return common.f()\n',
        });
        expect(out.filter(e => e.startsWith('spikes/x.py'))).toEqual([]);
    });
});

describe('names bound in the caller', () => {
    it('does not call another script\'s function through a local name', async () => {
        const out = await calls({
            'other.py': 'def w(s):\n    return s\n',
            'report.py': 'def report():\n    lines = []\n    w = lines.append\n    w("x")\n    return lines\n',
        });
        expect(out.filter(e => e.includes('other.py#w'))).toEqual([]);
    });

    it('still calls an imported function of that name', async () => {
        const out = await calls({
            'other.py': 'def w(s):\n    return s\n',
            'report.py': 'from other import w\n\ndef report():\n    return w("x")\n',
        });
        expect(out).toContain('report.py#report -> other.py#w');
    });
});

describe('package re-exports', () => {
    it('finds a method inherited from a class a package `__init__` re-exports', async () => {
        const out = await calls({
            'ui/__init__.py': '',
            'ui/mixins/__init__.py': 'from .processing_mixin import ProcessingMixin\n',
            'ui/mixins/processing_mixin.py': 'class ProcessingMixin:\n    def on_change(self):\n        return 1\n',
            'ui/app.py': 'from ui.mixins import ProcessingMixin\n\nclass App(ProcessingMixin):\n    def click(self):\n        return self.on_change()\n',
        });
        expect(out).toContain('ui/app.py#app.click -> ui/mixins/processing_mixin.py#processingmixin.on_change');
    });
});

describe('aliases next to other bindings', () => {
    const mods = {
        'pkg/__init__.py': '',
        'pkg/config.py': 'def load():\n    return 1\n',
        'pkg/a/__init__.py': '',
        'pkg/a/b.py': 'def f():\n    return 2\n',
    };

    it('`import a.b as c` calls into b', async () => {
        const out = await calls({ ...mods, 'main.py': 'import pkg.a.b as c\n\ndef run():\n    return c.f()\n' });
        expect(out).toContain('main.py#run -> pkg/a/b.py#f');
    });

    it('a `global` alias that the function only reads is still the module', async () => {
        const out = await calls({ ...mods, 'main.py': 'from pkg import config as cfg\n\ndef run():\n    global cfg\n    return cfg.load()\n' });
        expect(out).toContain('main.py#run -> pkg/config.py#load');
    });

    it('a `global` alias that the function reassigns is not followed', async () => {
        const out = await calls({ ...mods, 'main.py': 'from pkg import config as cfg\n\ndef run():\n    global cfg\n    cfg = object()\n    return cfg.load()\n' });
        expect(out.filter(e => e.includes('config.py#load'))).toEqual([]);
    });

    it('a class attribute of the same name does not hide the module from a method', async () => {
        const out = await calls({ ...mods, 'main.py': 'from pkg import config as cfg\n\nclass K:\n    cfg = 1\n\n    def run(self):\n        return cfg.load()\n' });
        expect(out).toContain('main.py#k.run -> pkg/config.py#load');
    });
});

describe('a bare call of a name the caller binds', () => {
    const lib = { 'lib.py': 'def atom_names(tag):\n    return [tag]\n' };

    it('a module-level lambda is not the imported function of that name', async () => {
        const out = await calls({ ...lib, 'main.py': 'from lib import atom_names\n\natom_names = lambda tag: [tag, tag]\n\ndef run():\n    return atom_names("x")\n' });
        expect(out.filter(e => e.includes('lib.py#atom_names'))).toEqual([]);
    });

    it('an optional import with a None fallback is still the imported function', async () => {
        const out = await calls({
            'fast.py': 'def speedup():\n    return 1\n',
            'main.py': 'try:\n    from fast import speedup\nexcept ImportError:\n    speedup = None\n\ndef run():\n    return speedup()\n',
        });
        expect(out).toContain('main.py#run -> fast.py#speedup');
    });

    it('a parameter or local of that name is not the imported function', async () => {
        const out = await calls({ ...lib, 'main.py': 'from lib import atom_names\n\ndef a(atom_names):\n    return atom_names("x")\n\ndef b():\n    atom_names = list\n    return atom_names("x")\n' });
        expect(out.filter(e => e.includes('lib.py#atom_names'))).toEqual([]);
    });

    it('a nested def of that name is the caller\'s own function; an unshadowed call still reaches the import', async () => {
        const out = await calls({ ...lib, 'main.py': 'from lib import atom_names\n\ndef a():\n    def atom_names(tag):\n        return tag\n    return atom_names("x")\n\ndef b():\n    return atom_names("x")\n' });
        expect(out).toContain('main.py#a -> main.py#a.atom_names');
        expect(out).toContain('main.py#b -> lib.py#atom_names');
        expect(out).not.toContain('main.py#a -> lib.py#atom_names');
    });
});
