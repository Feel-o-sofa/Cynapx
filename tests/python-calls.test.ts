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
let version = 0; // new for every index: the parser keeps its walk of the project per version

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
        await pipeline.processBatch(written.map(file_path => ({ event: 'ADD' as const, file_path, commit: 'c' })), ++version);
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

describe('review of phase 56: imports found by path', () => {
    it('does not take a standard library module for a project file of the same path', async () => {
        const out = await calls({
            'src/http/client.py': 'def get():\n    return 1\n',
            'src/logging/config.py': 'def dictConfig():\n    return 2\n',
            'main.py': 'import http.client\nfrom logging.config import dictConfig\n\ndef go():\n    http.client.get()\n    return dictConfig()\n',
        });
        expect(out.filter(e => e.startsWith('main.py'))).toEqual([]);
    });

    it('does not take `import json` for a project file in a file that edits sys.path', async () => {
        const out = await calls({
            'tools/json.py': 'def loads():\n    return 1\n',
            'spikes/a.py': 'import sys\nsys.path.insert(0, "../tools")\nimport json\n\ndef go():\n    return json.loads("1")\n',
        });
        expect(out.filter(e => e.startsWith('spikes/a.py'))).toEqual([]);
    });

    it('a sys.path in a comment or a string does not open the fallback', async () => {
        const out = await calls({
            'tools/analyze.py': 'def read_any():\n    return 1\n',
            'spikes/a.py': '# sys.path is not touched here\nNOTE = "sys.path.insert"\nimport analyze\n\ndef go():\n    return analyze.read_any()\n',
        });
        expect(out.filter(e => e.startsWith('spikes/a.py'))).toEqual([]);
    });

    it('does not take a declared third-party package for a project file', async () => {
        const out = await calls({
            'requirements.txt': 'requests>=2\nnumpy\n',
            'vendor_src/requests/api.py': 'def get():\n    return 1\n',
            'main.py': 'import requests.api\n\ndef go():\n    return requests.api.get()\n',
        });
        expect(out.filter(e => e.startsWith('main.py'))).toEqual([]);
    });
});

describe('review of phase 56: aliases', () => {
    const ab = { 'a.py': 'def run():\n    return 1\n', 'b.py': 'def run():\n    return 2\n' };

    it('an alias in a function is that function\'s own', async () => {
        const out = await calls({ ...ab, 'main.py': 'def test_a():\n    import a as mod\n    return mod.run()\n\ndef test_b():\n    import b as mod\n    return mod.run()\n' });
        expect(out).toContain('main.py#test_a -> a.py#run');
        expect(out).toContain('main.py#test_b -> b.py#run');
        expect(out).not.toContain('main.py#test_a -> b.py#run');
        expect(out).not.toContain('main.py#test_b -> a.py#run');
    });

    it('a name that came from a type is not an alias', async () => {
        const out = await calls({
            'mod.py': 'def load():\n    return 1\n',
            'types_mod.py': 'class Loader:\n    def load(self):\n        return 2\n',
            'main.py': 'from types_mod import Loader\n\ndef helper():\n    import mod as Loader\n    return Loader.load()\n\ndef run(x: Loader):\n    return x.load()\n',
        });
        expect(out).toContain('main.py#run -> types_mod.py#loader.load');
        expect(out).not.toContain('main.py#run -> mod.py#load');
    });

    it('an alias that the module rebinds is not followed', async () => {
        const out = await calls({
            'analyze.py': 'def load():\n    return 1\n',
            'main.py': 'import analyze as cfg\ncfg = object()\n\ndef run():\n    return cfg.load()\n',
        });
        expect(out.filter(e => e.includes('analyze.py#load'))).toEqual([]);
    });

    it('two modules of the same name under different aliases stay apart', async () => {
        const out = await calls({
            'a/__init__.py': '', 'b/__init__.py': '',
            'a/utils.py': 'def run():\n    return 1\n', 'b/utils.py': 'def run():\n    return 2\n',
            'main.py': 'from a import utils as a_utils\nfrom b import utils as b_utils\n\ndef go():\n    a_utils.run()\n    return b_utils.run()\n',
        });
        expect(out).toContain('main.py#go -> a/utils.py#run');
        expect(out).toContain('main.py#go -> b/utils.py#run');
        expect(out).toHaveLength(2);
    });

    it('one alias for two modules at module level is followed to neither', async () => {
        const out = await calls({ ...ab, 'main.py': 'try:\n    import a as mod\nexcept ImportError:\n    import b as mod\n\ndef go():\n    return mod.run()\n' });
        expect(out.filter(e => e.includes('.py#run'))).toEqual([]);
    });
});

describe('review of phase 56: names bound in the caller', () => {
    it('a parameter or a local hides a function of the same file', async () => {
        const out = await calls({ 'main.py': 'def helper():\n    return 1\n\ndef run(helper):\n    return helper()\n\ndef run2():\n    helper = lambda: 2\n    return helper()\n\ndef run3():\n    return helper()\n' });
        expect(out).toEqual(['main.py#run3 -> main.py#helper']);
    });

    it('a class defined inside the caller is still called by its name', async () => {
        const out = await calls({ 'main.py': 'def run():\n    class Engine:\n        pass\n    return Engine()\n' });
        expect(out.some(e => e.startsWith('main.py#run -> ') && e.includes('engine'))).toBe(true);
    });

    it('a nested def of that name is still the caller\'s own function', async () => {
        const out = await calls({ 'main.py': 'def helper():\n    return 1\n\ndef run():\n    def helper():\n        return 2\n    return helper()\n' });
        expect(out).toContain('main.py#run -> main.py#run.helper');
        expect(out).not.toContain('main.py#run -> main.py#helper');
    });
});

describe('review of phase 56: what a package exports', () => {
    it('only the names imported from the package are in scope', async () => {
        const out = await calls({
            'pkg/__init__.py': 'from .config import Config\nfrom .db import connect\n',
            'pkg/config.py': 'class Config:\n    pass\n\ndef load(path):\n    return {}\n',
            'pkg/db.py': 'def connect():\n    return None\n',
            'app.py': 'from json import load\nfrom pkg import connect\n\ndef run(f):\n    connect()\n    return load(f)\n',
        });
        expect(out).toContain('app.py#run -> pkg/db.py#connect');
        expect(out.filter(e => e.includes('pkg/config.py'))).toEqual([]);
    });

    it('a class is found through a re-export under its name, and through two levels', async () => {
        const out = await calls({
            'pkg/__init__.py': 'from .sub import Mixin\n',
            'pkg/sub/__init__.py': 'from .impl import Mixin\n',
            'pkg/sub/impl.py': 'class Mixin:\n    def go(self):\n        return 1\n',
            'app.py': 'from pkg import Mixin\n\nclass App(Mixin):\n    def click(self):\n        return self.go()\n',
        });
        expect(out).toContain('app.py#app.click -> pkg/sub/impl.py#mixin.go');
    });
});

describe('self.m() in a mixin, where the class that inherits it has m', () => {
    const mixin = (body: string, base = '') => `class Mixin${base}:\n    def click(self):\n        ${body}\n`;

    it('leads to the subclass, to another base of it, and to each class that uses the mixin', async () => {
        const out = await calls({
            'mixin.py': mixin('self.capture(self.show())'),
            'core.py': 'class Core:\n    def show(self):\n        return 1\n',
            'app.py': 'from core import Core\nfrom mixin import Mixin\n\nclass App(Mixin, Core):\n    def capture(self, x):\n        return x\n',
            'tool.py': 'from mixin import Mixin\n\nclass Tool(Mixin):\n    def capture(self, x):\n        return x\n',
            'other.py': 'class Other:\n    def capture(self, x):\n        return x\n',
        });
        expect(out.filter(e => e.startsWith('mixin.py#mixin.click')).sort()).toEqual([
            'mixin.py#mixin.click -> app.py#app.capture', 'mixin.py#mixin.click -> core.py#core.show', 'mixin.py#mixin.click -> tool.py#tool.capture',
        ]);
    });

    it('goes no further than the method the mixin or its base has, and guesses nothing past a library base', async () => {
        const app = 'from core import Core\nfrom mixin import Mixin\n\nclass App(Mixin, Core):\n    pass\n';
        const core = 'class Core:\n    def capture(self):\n        return 1\n';
        const own = await calls({ 'mixin.py': mixin('self.capture()') + '    def capture(self):\n        return 2\n', 'core.py': core, 'app.py': app });
        expect(own.filter(e => e.startsWith('mixin.py#mixin.click'))).toEqual(['mixin.py#mixin.click -> mixin.py#mixin.capture']);
        const library = await calls({ 'mixin.py': `import tk\n\n${mixin('self.capture()', '(tk.Frame)')}`, 'core.py': core, 'app.py': app });
        expect(library.filter(e => e.startsWith('mixin.py#mixin.click'))).toEqual([]);
    });
});

describe('self.x.m() where another class of the hierarchy sets x', () => {
    const db = 'class Db:\n    def save(self):\n        return 1\n\nclass Fake:\n    def save(self):\n        return 2\n';
    const from = async (files: Record<string, string>) => (await calls({ 'db.py': db, ...files })).filter(e => e.startsWith('user.py#user.go')).sort();
    const user = (base = '', init = '') => `from base import Base\n\nclass User${base}:\n${init}    def go(self):\n        return self.db.save()\n`;

    it('is found on a base, and on the classes that inherit a mixin', async () => {
        expect(await from({ 'base.py': 'import db as d\n\nclass Base:\n    def __init__(self):\n        self.db = d.Db()\n', 'user.py': user('(Base)') })).toEqual(['user.py#user.go -> db.py#db.save']);
        const app = (name: string, type: string) => `from db import ${type}\nfrom user import User\n\nclass ${name}(User):\n    def __init__(self):\n        self.db = ${type}()\n`;
        expect(await from({ 'base.py': '', 'user.py': user(), 'app.py': app('App', 'Db'), 'test_app.py': app('TestApp', 'Fake') }))
            .toEqual(['user.py#user.go -> db.py#db.save', 'user.py#user.go -> db.py#fake.save']);
    });

    it('is not guessed when the nearest class that sets it does not say what it is', async () => {
        const base = 'from db import Db\n\nclass Base:\n    def __init__(self):\n        self.db = Db()\n';
        expect(await from({ 'base.py': base, 'user.py': user('(Base)', '    def __init__(self, x):\n        self.db = x\n') })).toEqual([]);
        expect(await from({ 'base.py': base.replace('Db()', 'connect()'), 'user.py': user('(Base)') })).toEqual([]);
    });

    it('an attribute that is only None hides nothing', async () => {
        const out = await calls({
            'db.py': db,
            'mixin.py': 'class Mixin:\n    on_x = None\n    db = None\n    def close(self):\n        self.db = None\n    def go(self):\n        self.on_x()\n        self.db.save()\n',
            'app.py': 'from db import Db\nfrom mixin import Mixin\n\nclass App(Mixin):\n    def __init__(self):\n        self.db = Db()\n    def on_x(self):\n        return 1\n',
        });
        expect(out.filter(e => e.startsWith('mixin.py#mixin.go')).sort()).toEqual(['mixin.py#mixin.go -> app.py#app.on_x', 'mixin.py#mixin.go -> db.py#db.save']);
    });

    it('a callback kept in the attribute comes before a method of the subclass', async () => {
        const out = await calls({
            'mixin.py': 'class Mixin:\n    def __init__(self, cb):\n        self.done = cb\n    def go(self):\n        self.done()\n',
            'app.py': 'from mixin import Mixin\n\nclass App(Mixin):\n    def done(self):\n        return 1\n',
        });
        expect(out.filter(e => e.startsWith('mixin.py#mixin.go'))).toEqual([]);
    });
});

describe('a module variable made by a function of the same file without annotation', () => {
    const service = (returns: string) => `from other import Embedded\n\nclass Service:\n    def run(self):\n        return 1\n\ndef make(x):\n${returns}\n\nsvc = make(1)\n`;
    const others = {
        'other.py': 'class Embedded:\n    def run(self):\n        return 2\n    def stop(self):\n        return 3\n',
        'use.py': 'from svc import svc\n\ndef go():\n    svc.run()\n    svc.stop()\n',
    };
    const from = async (returns: string) => (await calls({ 'svc.py': service(returns), ...others })).filter(e => e.startsWith('use.py#go')).sort();

    it('is of the class that the function creates, or of each of them', async () => {
        expect(await from('    return Service()')).toEqual(['use.py#go -> svc.py#service.run']);
        expect(await from('    if x:\n        return Embedded()\n    elif x is None:\n        return None\n    return Service()')).toEqual([
            'use.py#go -> other.py#embedded.run', 'use.py#go -> other.py#embedded.stop', 'use.py#go -> svc.py#service.run',
        ]);
    });

    it('is of no class when the function returns anything else, or yields', async () => {
        for (const other of ['    if x:\n        return x\n    return Service()', '    yield 1\n    return Service()', '    return build()', '    def inner():\n        return Service()\n    return inner']) {
            expect(await from(other), other).toEqual([]);
        }
    });

    it('a class imported inside the function is found', async () => {
        const out = await calls({ ...others, 'svc.py': 'def make():\n    from other import Embedded\n    return Embedded()\n\nsvc = make()\n' });
        expect(out).toContain('use.py#go -> other.py#embedded.stop');
    });
});

describe('review of phase 56: smaller things', () => {
    it('a binding in a nested def does not hide the alias from the outer function', async () => {
        const out = await calls({
            'pkg/__init__.py': '', 'pkg/config.py': 'def load():\n    return 1\n',
            'main.py': 'from pkg import config as cfg\n\ndef outer():\n    def inner():\n        for cfg in range(3):\n            pass\n    return cfg.load()\n',
        });
        expect(out).toContain('main.py#outer -> pkg/config.py#load');
    });

    it('typed *args and **kwargs do not stop the rest of the parameters being read', async () => {
        const out = await calls({
            'lib.py': 'def f():\n    return 1\n',
            'main.py': 'from lib import f\n\ndef run(*args: int, **kwargs: str):\n    return f()\n\ndef run2(f, *args: int):\n    return f()\n',
        });
        expect(out).toContain('main.py#run -> lib.py#f');
        expect(out.filter(e => e.startsWith('main.py#run2'))).toEqual([]);
    });

    it('`from . import config as cfg` is followed', async () => {
        const out = await calls({
            'pkg/__init__.py': '', 'pkg/config.py': 'def load():\n    return 1\n',
            'pkg/main.py': 'from . import config as cfg\n\ndef run():\n    return cfg.load()\n',
        });
        expect(out).toContain('pkg/main.py#run -> pkg/config.py#load');
    });
});

describe('review 2 of phase 56: aliases and the names around them', () => {
    const a = { 'a.py': 'def run():\n    return 1\n' };

    it('an alias that its own function rebinds is not followed', async () => {
        const out = await calls({ ...a, 'main.py': 'def f():\n    import a as mod\n    mod = Fake()\n    mod.run()\n\nclass Fake:\n    pass\n' });
        expect(out.filter(e => e.startsWith('main.py#f ') && e.includes('a.py'))).toEqual([]);
    });

    it('a parameter of a nested function hides the outer function\'s alias', async () => {
        const out = await calls({ ...a, 'main.py': 'def outer():\n    import a as mod\n    def inner(mod):\n        mod.run()\n    return mod.run()\n' });
        expect(out).toContain('main.py#outer -> a.py#run');
        expect(out.filter(e => e.startsWith('main.py#outer.inner'))).toEqual([]);
    });

    it('an alias made in a class body is not the module\'s', async () => {
        const out = await calls({ ...a, 'main.py': 'class Box:\n    import a as mod\n\ndef other():\n    mod.run()\n' });
        expect(out.filter(e => e.startsWith('main.py#other'))).toEqual([]);
    });

    it('a closure sees the outer function\'s parameter, not the module function of that name', async () => {
        const out = await calls({ 'main.py': 'def helper():\n    return 1\n\ndef outer(helper):\n    def inner():\n        return helper()\n    return inner\n' });
        expect(out.filter(e => e.includes('#helper'))).toEqual([]);
    });
});

describe('review 2 of phase 56: what the project declares', () => {
    const lib = { 'backend/app/services/llm.py': 'def ask():\n    return 1\n' };
    const caller = 'import sys\nsys.path.insert(0, "backend")\nfrom app.services import llm\n\ndef t():\n    return llm.ask()\n';

    it('the project\'s own name and a tool setting declare nothing', async () => {
        const out = await calls({ ...lib, 'pyproject.toml': '[project]\nname = "app"\n[tool.pytest.ini_options]\npythonpath = ["backend"]\n', 'tests/test_x.py': caller });
        expect(out).toContain('tests/test_x.py#t -> backend/app/services/llm.py#ask');
    });

    it('a distribution imported under another name is still declared', async () => {
        const out = await calls({
            'pyproject.toml': '[project]\nname = "x"\ndependencies = [\n  "PyYAML>=6",\n  "google-cloud-storage",\n]\n',
            'src/yaml/loader.py': 'def load():\n    return 1\n', 'src/google/auth.py': 'def default():\n    return 1\n',
            'main.py': 'import yaml.loader\nfrom google.auth import default\n\ndef go():\n    yaml.loader.load()\n    return default()\n',
        });
        expect(out.filter(e => e.startsWith('main.py'))).toEqual([]);
    });

    it('a requirements file in a subfolder declares too', async () => {
        const out = await calls({
            'backend/requirements.txt': 'pytest\n', 'tools/pytest/plugin.py': 'def hook():\n    return 1\n',
            'main.py': 'import pytest.plugin\n\ndef go():\n    return pytest.plugin.hook()\n',
        });
        expect(out.filter(e => e.startsWith('main.py'))).toEqual([]);
    });

    it('two names taken through the same sub-package both reach their files', async () => {
        const out = await calls({
            'pkg/sub/a.py': 'def A():\n    return 1\n', 'pkg/sub/b.py': 'def B():\n    return 2\n',
            'pkg/sub/__init__.py': 'from .a import A\nfrom .b import B\n', 'pkg/__init__.py': 'from .sub import A, B\n',
            'app.py': 'from pkg import A, B\n\ndef run():\n    A()\n    return B()\n',
        });
        expect(out).toContain('app.py#run -> pkg/sub/a.py#a');
        expect(out).toContain('app.py#run -> pkg/sub/b.py#b');
    });
});

describe('review 2 of phase 56: relative module aliases', () => {
    it('`from . import utils as a` and `from .sub import utils as b` stay apart', async () => {
        const out = await calls({
            'pkg/__init__.py': '', 'pkg/sub/__init__.py': '',
            'pkg/utils.py': 'def run():\n    return 1\n', 'pkg/sub/utils.py': 'def run():\n    return 2\n',
            'pkg/app.py': 'from .sub import utils as b_utils\nfrom . import utils as a_utils\n\ndef go():\n    a_utils.run()\n    return b_utils.run()\n',
        });
        expect(out).toContain('pkg/app.py#go -> pkg/utils.py#run');
        expect(out).toContain('pkg/app.py#go -> pkg/sub/utils.py#run');
    });
});

describe('review 3 of phase 56: relative aliases and closures', () => {
    it('`from ..sub import utils` and `from .sub import utils` stay apart', async () => {
        const out = await calls({
            'sub/__init__.py': '', 'pkg/__init__.py': '', 'pkg/sub/__init__.py': '',
            'sub/utils.py': 'def run():\n    return 1\n', 'pkg/sub/utils.py': 'def run():\n    return 2\n',
            'pkg/app.py': 'from .sub import utils as inner_u\nfrom ..sub import utils as outer_u\n\ndef go():\n    outer_u.run()\n    return inner_u.run()\n',
        });
        expect(out).toContain('pkg/app.py#go -> sub/utils.py#run');
        expect(out).toContain('pkg/app.py#go -> pkg/sub/utils.py#run');
    });

    it('a def inside the inner function is called even when an outer parameter has its name', async () => {
        const out = await calls({ 'main.py': 'def outer(helper):\n    def inner():\n        def helper():\n            return 2\n        return helper()\n    return inner\n' });
        expect(out).toContain('main.py#outer.inner -> main.py#outer.inner.helper');
    });

    it('two modules that both star-import a package each reach their own name', async () => {
        const out = await calls({
            'pkg/sub/a.py': 'def A():\n    return 1\n', 'pkg/sub/b.py': 'def B():\n    return 2\n',
            'pkg/sub/__init__.py': 'from .a import A\nfrom .b import B\n',
            'pkg/mid1/__init__.py': 'from ..sub import *\n', 'pkg/mid2/__init__.py': 'from ..sub import *\n', 'pkg/__init__.py': '',
            'app.py': 'from pkg.mid1 import A\nfrom pkg.mid2 import B\n\ndef run():\n    A()\n    return B()\n',
        });
        expect(out).toContain('app.py#run -> pkg/sub/b.py#b');
    });

    it('markers, include-group, setup.cfg and a literal setup.py are read as they should be', async () => {
        const lib = { 'backend/app/services/llm.py': 'def ask():\n    return 1\n', 'src/yaml2/x.py': 'def f():\n    return 1\n' };
        const caller = 'import sys\nsys.path.insert(0, "backend")\nfrom app.services import llm\n\ndef t():\n    return llm.ask()\n';
        const out = await calls({
            ...lib,
            'pyproject.toml': '[project]\nname = "x"\ndependencies = ["uvicorn>=0.20; python_version >= \'3.10\' and extra == \'app\'"]\n[dependency-groups]\ndev = [{ include-group = "app" }]\n',
            'tests/test_x.py': caller,
        });
        expect(out).toContain('tests/test_x.py#t -> backend/app/services/llm.py#ask');
        const declared = await calls({
            'setup.cfg': '[options]\ninstall_requires =\n    requests>=2\n    pytest\n',
            'setup.py': 'from setuptools import setup\nsetup(install_requires=["numpy", \'rich\'])\n',
            'src/pytest/plugin.py': 'def hook():\n    return 1\n', 'src/rich/t.py': 'def p():\n    return 1\n',
            'main.py': 'import pytest.plugin\nimport rich.t\n\ndef go():\n    pytest.plugin.hook()\n    return rich.t.p()\n',
        });
        expect(declared.filter(e => e.startsWith('main.py'))).toEqual([]);
    });

    it('extras in setup.py and setup.cfg, a requirement with extras, and quoted or inline keys in pyproject.toml', async () => {
        const used = async (files: Record<string, string>, name: string) => (await calls({
            ...files, [`src/${name}/t.py`]: 'def p():\n    return 1\n', 'main.py': `import sys\nsys.path.insert(0, "src")\nfrom ${name} import t\n\ndef go():\n    return t.p()\n`,
        })).some(e => e.startsWith('main.py#go -> src/'));
        const setup = { 'setup.py': 'setup(\n  install_requires=["uvicorn[standard]>=0.20", "rich"],  # "app"\n  extras_require={"docs": ["sphinx[x]"], "app": ["numpy"]},\n)\n' };
        for (const name of ['uvicorn', 'rich', 'sphinx', 'numpy']) expect(await used(setup, name), name).toBe(false);
        for (const name of ['app', 'docs']) expect(await used(setup, name), name).toBe(true);
        // A computed entry after many comments: read in no time, and declares nothing.
        const computed = { 'setup.py': `setup(install_requires=[\n${'  # "pkg", ########\n'.repeat(200)}  "app", *more()])\n` };
        expect(await used(computed, 'app')).toBe(true);
        const cfg = { 'setup.cfg': '[metadata]\nname = app\n[options]\ninstall_requires =\n    rich\n[options.extras_require]\ndev =\n    sphinx\ntest = numpy\n[tool]\nx =\n    docs\n' };
        for (const name of ['rich', 'sphinx', 'numpy']) expect(await used(cfg, name), name).toBe(false);
        for (const name of ['app', 'dev', 'docs']) expect(await used(cfg, name), name).toBe(true);
        const toml = { 'pyproject.toml': '[project]\nname = "docs"\noptional-dependencies = { dev = ["sphinx"] }\n[dependency-groups]\n"app" = ["rich"]\n' };
        for (const name of ['sphinx', 'rich']) expect(await used(toml, name), name).toBe(false);
        for (const name of ['app', 'dev', 'docs']) expect(await used(toml, name), name).toBe(true);
    });
});

describe('module variables', () => {
    const pkg = { 'app/__init__.py': '', 'app/services/__init__.py': '' };
    const service = 'class OCRService:\n    def recognize(self):\n        return 1\n\nclass Other:\n    def recognize(self):\n        return 2\n\n';
    const ocr = (tail: string) => ({ ...pkg, 'app/services/ocr.py': service + tail });
    const use = 'from app.services.ocr import ocr_service\n\ndef handle():\n    return ocr_service.recognize()\n';
    const RECOGNIZE = 'app/services/ocr.py#ocrservice.recognize';
    const OTHER = 'app/services/ocr.py#other.recognize';

    it('follows `v = Service()` through `from m import v` and `m.v`', async () => {
        const out = await calls({
            ...ocr('ocr_service = OCRService()\n'),
            'app/routers.py': use,
            'app/routers2.py': 'from app.services import ocr\n\ndef handle():\n    return ocr.ocr_service.recognize()\n',
        });
        expect(out).toContain(`app/routers.py#handle -> ${RECOGNIZE}`);
        expect(out).toContain(`app/routers2.py#handle -> ${RECOGNIZE}`);
    });

    it('follows the variable inside its own file and a renamed import', async () => {
        const out = await calls({
            ...ocr('ocr_service = OCRService()\n\ndef warm():\n    return ocr_service.recognize()\n'),
            'app/routers.py': 'from app.services.ocr import ocr_service as svc\n\ndef handle():\n    return svc.recognize()\n',
        });
        expect(out).toContain(`app/services/ocr.py#warm -> ${RECOGNIZE}`);
        expect(out).toContain(`app/routers.py#handle -> ${RECOGNIZE}`);
    });

    it('takes the type from an annotation and from a function\'s return annotation', async () => {
        const out = await calls({
            ...ocr('def make():\n    return unknown()\n\ndef build() -> OCRService:\n    return OCRService()\n\nannotated: OCRService = make()\nbuilt = build()\n'),
            'app/routers.py': 'from app.services.ocr import annotated, built\n\ndef a():\n    return annotated.recognize()\n\ndef b():\n    return built.recognize()\n',
        });
        expect(out).toContain(`app/routers.py#a -> ${RECOGNIZE}`);
        expect(out).toContain(`app/routers.py#b -> ${RECOGNIZE}`);
    });

    it('`v = None` beside one typed assignment, also through `global`, is that type', async () => {
        const out = await calls({
            ...ocr('ocr_service = None\n\ndef init():\n    global ocr_service\n    ocr_service = OCRService()\n'),
            'app/routers.py': use,
        });
        expect(out).toContain(`app/routers.py#handle -> ${RECOGNIZE}`);
    });

    it.each([
        ['module level rebinding to another class', 'ocr_service = OCRService()\nocr_service = Other()\n'],
        ['a `global` assignment of another class', 'ocr_service = OCRService()\n\ndef init():\n    global ocr_service\n    ocr_service = Other()\n'],
        ['a call nothing shows the type of', 'ocr_service = unknown()\n'],
        ['a `global` assignment in a method', 'ocr_service = OCRService()\n\nclass Switch:\n    def swap(self):\n        global ocr_service\n        ocr_service = Other()\n'],
        ['a `global` import in a function', 'ocr_service = OCRService()\n\ndef swap():\n    global ocr_service\n    from ext import ocr_service\n'],
        ['a `case` capture of that name', 'ocr_service = OCRService()\nmatch 1:\n    case ocr_service:\n        pass\n'],
        ['a loop variable of that name', 'ocr_service = OCRService()\nfor ocr_service in []:\n    pass\n'],
        ['a def of that name', 'ocr_service = OCRService()\n\ndef ocr_service():\n    return 1\n'],
    ])('gives no type for %s', async (_name, tail) => {
        const out = await calls({ ...ocr(tail), 'app/routers.py': use });
        expect(out.filter(e => e.startsWith('app/routers.py') && e.includes('.recognize'))).toEqual([]);
    });

    it.each([
        ['an import in the function with None as its fallback', 'def go():\n    try:\n        import utils\n    except ImportError:\n        utils = None\n    return utils.run()\n', 'go'],
        ['`global` in a function inside one with a parameter of that name', 'import utils\n\ndef outer(utils):\n    def inner():\n        global utils\n        return utils.run()\n    return inner\n', 'inner'],
        ['an import in a function inside one with a local of that name', 'def outer():\n    utils = 1\n    def inner():\n        import utils\n        return utils.run()\n    return inner\n', 'inner'],
    ])('a module is still found through %s', async (_name, body, from) => {
        const out = await calls({ 'utils.py': 'def run():\n    return 1\n', 'app.py': body });
        expect(out.filter(e => e.endsWith('utils.py#run') && e.split(' -> ')[0].endsWith(from))).toHaveLength(1);
    });

    it.each([
        ['another package', 'from ext import ocr_service\n\ndef handle():\n    return ocr_service.recognize()\n'],
        ['a plain value of this file', 'ocr_service = 5\n\ndef handle():\n    return ocr_service.recognize()\n'],
        ['a loop at module level', 'for ocr_service in []:\n    ocr_service.recognize()\n'],
        ['a comprehension', 'def handle():\n    return [ocr_service.recognize() for ocr_service in []]\n'],
        ['a lambda', 'handle = lambda ocr_service: ocr_service.recognize()\n'],
        ['another project file, where it is a plain value', 'from app.other import ocr_service\n\ndef handle():\n    return ocr_service.recognize()\n'],
    ])('is not used when the name comes from %s, though an imported file has a variable of that name', async (_name, body) => {
        const out = await calls({
            ...ocr('ocr_service = OCRService()\n'), 'app/other.py': 'ocr_service = 5\n',
            'app/routers.py': `from app.services.ocr import Other\n${body}`,
        });
        expect(out.filter(e => e.startsWith('app/routers.py') && e.includes('.recognize'))).toEqual([]);
    });

    it('is not used where the caller binds the name itself', async () => {
        const out = await calls({
            ...ocr('ocr_service = OCRService()\n'),
            'app/routers.py': 'from app.services.ocr import ocr_service\n\ndef handle(ocr_service):\n    return ocr_service.recognize()\n\ndef local():\n    ocr_service = make()\n    return ocr_service.recognize()\n\ndef make():\n    return None\n',
        });
        expect(out.filter(e => e.includes('.recognize'))).toEqual([]);
    });

    it('makes no edge when two imported files have a variable of that name', async () => {
        const out = await calls({
            ...pkg,
            'app/services/a.py': 'class A:\n    def go(self):\n        return 1\n\nclient = A()\n',
            'app/services/b.py': 'class B:\n    def go(self):\n        return 2\n\nclient = B()\n',
            'app/main.py': 'from app.services import a, b\nfrom app.services.a import client\nfrom app.services.b import client\n\ndef run():\n    return client.go()\n',
        });
        expect(out.filter(e => e.includes('.go'))).toEqual([]);
    });
});

describe('a type written with its module', () => {
    const client = 'class Client:\n    def run(self):\n        return 1\n';
    const files = { 'ours/__init__.py': '', 'ours/client.py': client, 'other/__init__.py': 'from .impl import Client\n', 'other/impl.py': client, 'other/client.py': client };
    const target = async (body: string) => (await calls({ ...files, 'm.py': body })).filter(e => /^m\.py#(?:\w+\.)?go /.test(e) && e.endsWith('.run')).map(e => e.split(' -> ')[1].split('#')[0]);

    it.each([
        ['another project module of that last name', 'from ours import client\nimport other.client\n\ndef go():\n    c = other.client.Client()\n    return c.run()\n', ['other/client.py']],
        ['a module outside the project', 'from ours.client import Client\nimport ext.client\n\ndef go():\n    c = ext.client.Client()\n    return c.run()\n', []],
        ['the same in an annotation', 'from ours.client import Client\nimport ext.client\n\ndef go(c: ext.client.Client):\n    return c.run()\n', []],
        ['a module imported from its package', 'from ours import client\n\ndef go():\n    c = client.Client()\n    return c.run()\n', ['ours/client.py']],
        ['an alias', 'import ours.client as oc\nimport other.client\n\ndef go(c: oc.Client):\n    return c.run()\n', ['ours/client.py']],
        ['an alias, in an attribute', 'import ours.client as oc\nimport other.client\n\nclass App:\n    def __init__(self):\n        self.x = oc.Client()\n\n    def go(self, oc):\n        return self.x.run()\n', ['ours/client.py']],
        ['an alias made in the method that sets the attribute', 'import other.client\n\nclass App:\n    def __init__(self):\n        import ours.client as oc\n        self.x = oc.Client()\n\n    def go(self):\n        return self.x.run()\n', ['ours/client.py']],
        ['an alias that the inner function shadows', 'def outer():\n    import ours.client as oc\n    c = oc.Client()\n    def go():\n        oc = 1\n        return c.run()\n    return go\n', ['ours/client.py']],
        ['a package that passes the class on', 'import other\nfrom other import Client as C\n\ndef go():\n    c = other.Client()\n    return c.run()\n', ['other/impl.py']],
    ])('%s', async (_name, body, expected) => {
        expect(await target(body)).toEqual(expected);
    });
});

describe('the type of a local variable, with functions inside functions', () => {
    const types = 'class A:\n    def run(self):\n        return 1\n\nclass B:\n    def run(self):\n        return 2\n\n';
    /** What `run` the function `from` calls. */
    const runs = async (body: string, from: string) => (await calls({ 'm.py': types + body }))
        .filter(e => e.split(' -> ')[0].endsWith(from) && e.endsWith('.run')).map(e => /#(\w)\.run$/.exec(e)?.[1]);

    it.each([
        ['an inner function binds the name to another type', 'def outer():\n    c = A()\n    def inner():\n        c = B()\n        return c\n    return c.run()\n', 'outer', ['a']],
        ['only an inner function binds the name', 'def outer(c):\n    def inner():\n        c = B()\n        return c\n    return c.run()\n', 'outer', []],
        ['a class inside binds the name', 'def outer():\n    c = A()\n    class K:\n        c = B()\n    return c.run()\n', 'outer', ['a']],
        ['the inner function reads the outer local', 'def outer():\n    c = A()\n    def inner():\n        return c.run()\n    return inner\n', 'inner', ['a']],
        ['the inner function reads the outer parameter', 'def outer(c: A):\n    def inner():\n        return c.run()\n    return inner\n', 'inner', ['a']],
        ['the inner function has its own', 'def outer():\n    c = A()\n    def inner(c: B):\n        return c.run()\n    return inner\n', 'inner', ['b']],
        ['the inner function has its own of unknown type', 'def outer():\n    c = A()\n    def inner(c):\n        return c.run()\n    return inner\n', 'inner', []],
        ['`nonlocal` in the inner function gives the outer name a second type', 'def outer():\n    c = A()\n    def inner():\n        nonlocal c\n        c = B()\n    inner()\n    return c.run()\n', 'outer', []],
        ['`nonlocal` further in means the function between', 'def outer(c):\n    def middle():\n        c = B()\n        def inner():\n            nonlocal c\n        return inner\n    return c.run()\n', 'outer', []],
        ['`nonlocal` over two levels means the outer name', 'def outer():\n    c = A()\n    def middle():\n        nonlocal c\n        def inner():\n            nonlocal c\n            c = B()\n        inner()\n    middle()\n    return c.run()\n', 'outer', []],
        ['`nonlocal` over a function that does not have the name', 'def outer():\n    c = A()\n    def middle():\n        def inner():\n            nonlocal c\n            c = B()\n        inner()\n    middle()\n    return c.run()\n', 'outer', []],
        ['a comprehension has a variable of that name', 'def outer(c: A, cs):\n    return [c.run() for c in cs]\n', 'outer', []],
        ['a method does not see a name of its class body', 'def outer():\n    c = A()\n    class K:\n        c = B()\n        def go(self):\n            return c.run()\n    return K\n', 'go', ['a']],
    ])('%s', async (_name, body, from, expected) => {
        expect(await runs(body, from)).toEqual(expected);
    });
});

describe('Python types as current code writes them', () => {
    const base = 'from typing import Annotated, ClassVar, Optional, Union, Any\n\nclass Base:\n    def run(self): pass\n    def copy(self) -> "Base": return self\n\nclass Other:\n    def run(self): pass\n\ndef mk() -> Base | None: pass\nasync def amk() -> Optional["Base"]: pass\n\n';
    const to = async (body: string) => (await calls({ 'm.py': base + body })).filter(e => /^m\.py#(go|h\.go) -> .*\.run$/.test(e)).map(e => e.split('#').pop());
    it.each([
        ['X | None', 'def go(x: Base | None): x.run()\n'], ['None | X in quotes', 'def go(x: "None | Base"): x.run()\n'],
        ['Optional of a quoted name', 'def go(x: Optional["Base"]): x.run()\n'], ['Union with None', 'def go(x: Union[Base, None] = None): x.run()\n'],
        ['Annotated', 'def go(x: Annotated[Base, "doc"]): x.run()\n'], ['an annotated local', 'def go():\n    x: Base | None = load()\n    x.run()\n'],
        ['a returned X | None', 'def go():\n    x = mk()\n    x.run()\n'], ['a walrus', 'def go():\n    if (x := mk()): x.run()\n'],
        ['await', 'async def go():\n    x = await amk()\n    x.run()\n'], ['one or None', 'def go(on):\n    x = Base() if on else None\n    x.run()\n'],
        ['a default', 'def go(x: Base | None = None):\n    y = x or Base()\n    y.run()\n'], ['a method of a parameter', 'def go(x: Base):\n    x = x.copy()\n    x.run()\n'],
        ['a comprehension', 'def go(xs: list[Base]):\n    return [x.run() for x in xs]\n'], ['enumerate', 'def go(xs: list[Base]):\n    for i, x in enumerate(xs): x.run()\n'],
        ['values of a dict', 'def go(xs: dict[str, Base]):\n    for x in xs.values(): x.run()\n'], ['items of a dict', 'def go(xs: dict[str, Base]):\n    for k, x in xs.items(): x.run()\n'],
        ['a dict by key', 'def go(xs: dict[str, Base]):\n    xs["a"].run()\n'], ['a field in the class body', 'class H:\n    f: Base | None = None\n    def go(self): self.f.run()\n'],
        ['an annotated attribute', 'class H:\n    def __init__(self):\n        self.f: Base | None = None\n    def go(self): self.f.run()\n'],
        ['a list attribute', 'class H:\n    def __init__(self, fs: list[Base]):\n        self.fs = fs\n    def go(self):\n        for f in self.fs: f.run()\n'],
        ['a loop, whatever the name is afterwards', 'def go(xs: list[Base]):\n    for x in xs:\n        x.run()\n    x = Other()\n'],
        ['a parameter given a new value', 'def go(x: Other | None = None):\n    x = Base()\n    x.run()\n'],
    ])('%s', async (_name, body) => { expect(await to(body)).toEqual(['base.run']); });

    it.each([
        ['a choice of two types', 'def go(x: Base | Other): x.run()\n'], ['Any', 'def go(x: Any): x.run()\n'],
        ['one or the other', 'def go(on):\n    x = Base() if on else Other()\n    x.run()\n'], ['the keys of a dict', 'def go(xs: dict[str, Base]):\n    for x in xs: x.run()\n'],
        ['a lambda of that name', 'def go(x: Base):\n    return lambda x: x.run()\n'], ['a loop that gives it another value', 'def go(xs: list[Base], y):\n    for x in xs:\n        x = y\n        x.run()\n        x = Other()\n'],
        ['a comprehension over something unknown', 'def go(x: Base, ys):\n    return [x.run() for x in ys]\n'],
    ])('gives no edge for %s', async (_name, body) => { expect(await to(body)).toEqual([]); });

    it('takes a class with a leading underscore for a class, and a constant for its value', async () => {
        const out = await calls({
            'p.py': 'class _Base:\n    def run(self): pass\n\nclass _Kid(_Base):\n    def a(self): super().run()\n    def b(self): super(_Kid, self).run()\n    def c(self): _Base.run(self)\n\ndef d(x: _Base): x.run()\ndef e() -> _Base: return _Base()\ndef f(): e().run()\n\nCACHE = _Base()\n_CACHE = _Base()\ndef g(): CACHE.run()\ndef h(): _CACHE.run()\n',
            'q.py': 'import p\nfrom p import CACHE\ndef i(): CACHE.run()\ndef j(): p._Base.run(None)\n',
        });
        expect(out.filter(e => e.endsWith('-> p.py#_base.run')).map(e => e.split(' ')[0].split('#')[1])).toEqual(['_kid.a', '_kid.b', '_kid.c', 'd', 'f', 'g', 'h', 'i', 'j']);
    });
});
