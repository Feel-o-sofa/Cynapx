/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 *
 * Creating an object is a call of its class, and the class calls its own
 * constructor: `helper <- Client.__init__ <- Client <- whoever creates one`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseManager } from '../src/db/database';
import { NodeRepository } from '../src/db/node-repository';
import { EdgeRepository } from '../src/db/edge-repository';
import { UpdatePipeline } from '../src/indexer/update-pipeline';
import { createDefaultParser } from '../src/indexer/default-parser';
import { GraphEngine } from '../src/graph/graph-engine';
import { getCallersHandler } from '../src/server/tools/get-callers';
import { analyzeImpactHandler } from '../src/server/tools/analyze-impact';
import { toCanonical } from '../src/utils/paths';
import type { ChangeType } from '../src/indexer/types';

let dir: string;
const open: DatabaseManager[] = [];
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-new-')); });
afterEach(() => {
    while (open.length) open.pop()!.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
});

const write = (files: Record<string, string>) => {
    for (const [rel, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), text);
    }
};

function openIndex() {
    const manager = new DatabaseManager(':memory:');
    open.push(manager);
    const db = manager.getDb(), nodes = new NodeRepository(db), edges = new EdgeRepository(db);
    const pipeline = new UpdatePipeline(db, nodes, edges, createDefaultParser(), undefined, undefined, undefined, dir);
    (pipeline as any).embeddingManager = { refreshAll: async () => {}, isAvailable: false };
    const names = (q: string) => q.slice(q.indexOf('#') + 1).replace(`${toCanonical(dir)}/`, '');
    return {
        store: (files: string[], event: ChangeType) => pipeline.processBatch(files.map(f => ({ event, file_path: path.join(dir, f), commit: 'c' })), 1),
        calls: () => (db.prepare(`SELECT f.qualified_name AS f, t.qualified_name AS t FROM edges e JOIN nodes f ON f.id = e.from_id
            JOIN nodes t ON t.id = e.to_id WHERE e.edge_type = 'calls'`).all() as { f: string; t: string }[]).map(r => `${names(r.f)} -> ${names(r.t)}`).sort(),
        callersOf: async (rel: string) => (JSON.parse((await getCallersHandler.execute({ qualified_name: `${toCanonical(dir)}/${rel}` },
            { getContext: () => ({ graphEngine: new GraphEngine(nodes, edges) }) } as any)).content[0].text) as { qname: string; via?: string }[])
            .map(c => c.via ? `${names(c.qname)} via ${names(c.via)}` : names(c.qname)),
        impactOf: async (rel: string) => (JSON.parse((await analyzeImpactHandler.execute({ qualified_name: `${toCanonical(dir)}/${rel}` },
            { getContext: () => ({ graphEngine: new GraphEngine(nodes, edges) }) } as any)).content[0].text) as { node: string }[]).map(r => names(r.node)),
    };
}

async function callsIn(files: Record<string, string>) {
    write(files);
    const index = openIndex();
    await index.store(Object.keys(files).filter(f => !f.endsWith('.json')), 'ADD');
    return index;
}

describe('creating an object', () => {
    it.each([
        ['a.py', 'class Svc:\n    def __init__(self):\n        pass\n\ndef make():\n    return Svc()\n', 'svc.__init__'],
        ['a.ts', 'class Svc { constructor() {} }\nexport function make() { return new Svc(); }\n', 'svc.constructor'],
        ['A.java', 'class Svc { Svc() {} }\nclass App { Svc make() { return new Svc(); } }\n', 'svc.svc'],
        ['A.cs', 'class Svc { public Svc() {} }\nclass App { Svc make() { return new Svc(); } }\n', 'svc.svc'],
        ['a.php', '<?php\nclass Svc { function __construct() {} }\nfunction make() { return new Svc(); }\n', 'svc.__construct'],
        ['a.cpp', 'class Svc { public: Svc() {} };\nvoid make() { Svc* s = new Svc(); }\n', 'svc.svc'],
    ])('is in the impact of the constructor: %s', async (file, code, constructor) => {
        const index = await callsIn({ [file]: code });
        expect((await index.impactOf(`${toCanonical(file)}#${constructor}`)).filter(n => /(^|\.)make$/.test(n))).toHaveLength(1);
    });

    it('Python', async () => {
        const index = await callsIn({ 'a.py': 'def low():\n    return 1\n\nclass Svc:\n    def __init__(self):\n        low()\n\nclass Kid(Svc):\n    def __init__(self):\n        super().__init__()\n\ndef make():\n    return Svc()\n' });
        expect(index.calls()).toEqual(['kid -> kid.__init__', 'kid.__init__ -> svc.__init__', 'make -> svc', 'svc -> svc.__init__', 'svc.__init__ -> low']);
        expect(await index.callersOf('a.py#svc.__init__')).toEqual(['kid.__init__', 'make via svc', 'svc']);
    });

    it('Java: nested, generic, anonymous, super(...), and a type of a library', async () => {
        const index = await callsIn({
            'Base.java': 'package p; class Base { Base(int n) { Util.low(); } Base() { this(1); } }\n',
            'Util.java': 'package p; class Util { static void low() {} }\n',
            'Svc.java': `package p; import java.util.*;
class Svc extends Base {
  private final Box<String> box = new Box<>();
  static class Box<T> { Box() { Util.low(); } }
  Svc() { super(1); new Svc.Box<String>(); }
  static Svc make() { List<String> l = new ArrayList<>(); return new Svc(); }
  Object sub() { return new Base() { public void run() { new Svc(); } }; }
  void svc() {}
}`,
        });
        expect(index.calls()).toEqual([
            'base -> base.base', 'base.base -> util.low', 'svc -> svc.box', 'svc -> svc.svc', 'svc.box -> svc.box.box', 'svc.box.box -> util.low',
            'svc.make -> svc', 'svc.sub -> base', 'svc.sub -> svc', 'svc.svc -> base', 'svc.svc -> svc.box',
        ]);
    });

    it('Java: a method that shares the name of its class but for case is no constructor', async () => {
        expect((await callsIn({ 'Local.java': 'class Local { void local() {} }\n' })).calls()).toEqual([]);
    });

    it('C#: new(), an initializer, base(...), a namespace, and a method that returns a type', async () => {
        const index = await callsIn({ 'a.cs': `namespace N {
  class Base { public Base(int n) { Util.Low(); } }
  class Svc : Base {
    private readonly Base _b = new(1);
    public Svc() : base(1) { }
    public static Svc Make() { return new N.Svc { }; }
    static void Local() { Base b = new(2); }
  }
  static class Util { public static void Low() { } }
}` });
        expect(index.calls()).toEqual(['base -> base.base', 'base.base -> util.low', 'svc -> base', 'svc -> svc.svc', 'svc.local -> base', 'svc.make -> svc', 'svc.svc -> base']);
    });

    it('PHP: self, static, parent, and qualified names through composer', async () => {
        const index = await callsIn({
            'composer.json': '{"autoload":{"psr-4":{"App\\\\":"src/"}}}',
            'src/Sub/Client.php': '<?php\nnamespace App\\Sub;\nclass Client { function __construct() { low(); } }\nfunction low() {}\n',
            'src/Main.php': `<?php
namespace App;
use App\\Sub\\Client;
class Main extends Client {
  function __construct() { parent::__construct(); }
  static function a() { return new self(); }
  function b() { return new static; }
  function c() { return new parent(); }
  function d() { return new \\App\\Sub\\Client(); }
  function e() { return new Sub\\Client; }
  function f() { return new Client; }
  function g() { return new \\Vendor\\Client; }
  function h($x) { return new $x; }
}`,
        });
        expect(index.calls()).toEqual([
            'client -> client.__construct', 'client.__construct -> low', 'main -> main.__construct', 'main.__construct -> client.__construct',
            'main.a -> main', 'main.b -> main', 'main.c -> client', 'main.d -> client', 'main.e -> client', 'main.f -> client',
        ]);
    });

    it('of a library is no call of the project class with that name', async () => {
        const index = await callsIn({
            'src/main/java/app/ArrayList.java': 'package app; public class ArrayList { static class Part {} }\n',
            'src/main/java/app/Thread.java': 'package app; class Thread {}\n',
            'src/main/java/app/util/Date.java': 'package app.util; public class Date {}\n',
            'src/main/java/other/Use.java': `package other; import java.util.Date; import java.util.*;
class Use {
  Object a() { return new java.util.ArrayList<String>(); }
  Object b() { return new Date(); }
  Object c() { return new Thread(); }
  Object d() { return new ArrayList(); }
}\n`,
            'App/StringBuilder.cs': 'namespace App { public class StringBuilder { } }\n',
            'Other/Use.cs': 'namespace Other { class UseCs { object Run() { return new System.Text.StringBuilder(); } object Ours() { return new App.StringBuilder(); } } }\n',
            'php/composer.json': '{"autoload":{"psr-4":{"App\\\\":"src/"}}}',
            'php/src/Console/Client.php': '<?php\nnamespace App\\Console;\nclass Client {}\n',
            'php/src/Run.php': '<?php\nnamespace App;\nuse Vendor\\Console\\Client;\nuse App\\Console\\Client as Ours;\nfunction theirs() { return new Client; }\nfunction ours() { return new Ours; }\n',
        });
        expect(index.calls()).toEqual(['ours -> client', 'usecs.ours -> stringbuilder']);
    });

    it('Java: finds a class by its import, a wildcard, its full name, and the package of a test', async () => {
        const index = await callsIn({
            'core/src/main/java/app/Svc.java': 'package app; public class Svc { public static class Part {} }\n',
            'web/src/main/java/web/Use.java': `package web; import app.Svc;
class Use { Object a() { return new Svc(); } Object b() { return new Svc.Part(); } Object c() { return new app.Svc(); } }\n`,
            'web/src/main/java/web/Wild.java': 'package web; import app.*;\nclass Wild { Object a() { return new Svc(); } }\n',
            'core/src/test/java/app/SvcTest.java': 'package app; class SvcTest { Object a() { return new Svc(); } }\n',
        });
        expect(index.calls()).toEqual(['svctest.a -> svc', 'use.a -> svc', 'use.b -> svc.part', 'use.c -> svc', 'wild.a -> svc']);
    });

    it('C++', async () => {
        const index = await callsIn({ 'a.cpp': 'void low() {}\nclass Client {\npublic:\n  Client() { low(); }\n};\nClient* make() { return new Client(); }\n' });
        expect(index.calls()).toEqual(['client -> client.client', 'client.client -> low', 'make -> client']);
    });

    it('PHP: a class and a base in a namespace are found when their file is written later', async () => {
        const index = await callsIn({
            'composer.json': '{"autoload":{"psr-4":{"App\\\\":"src/"}}}',
            'src/Main.php': '<?php\nnamespace App;\nuse App\\Sub\\Client;\nclass Main extends \\App\\Sub\\Base { function __construct() { parent::__construct(); } function b() { return new Client; } }\n',
        });
        expect(index.calls()).toEqual(['main -> main.__construct']);
        write({
            'src/Sub/Client.php': '<?php\nnamespace App\\Sub;\nclass Client {}\n',
            'src/Sub/Base.php': '<?php\nnamespace App\\Sub;\nclass Base { function __construct() {} }\n',
        });
        await index.store(['src/Sub/Client.php', 'src/Sub/Base.php'], 'ADD');
        expect(index.calls()).toEqual(['base -> base.__construct', 'main -> main.__construct', 'main.__construct -> base.__construct', 'main.b -> client']);
    });

    it('is found again when the class appears after its user', async () => {
        const user: Record<string, string> = {
            'Make.java': 'package p; class Make { Object make() { return new Svc(); } }\n',
            'Make.cs': 'class Make { object Run() { return new Svc(); } }\n',
            'make.php': '<?php\nfunction make() { return new Svc(); }\n',
        };
        const late: Record<string, string> = {
            'Svc.java': 'package p; class Svc { Svc() {} }\n',
            'Svc.cs': 'class Svc { public Svc() {} }\n',
            'svc.php': '<?php\nclass Svc { function __construct() {} }\n',
        };
        const index = await callsIn(user);
        expect(index.calls()).toEqual([]);
        write(late);
        await index.store(Object.keys(late), 'ADD');
        const fresh = openIndex();
        await fresh.store([...Object.keys(user), ...Object.keys(late)], 'ADD');
        expect(index.calls()).toEqual(fresh.calls());
        expect(index.calls().filter(c => /^make.* -> svc$/.test(c))).toHaveLength(3);
    });
});
