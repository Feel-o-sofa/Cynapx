/**
 * WP-3 call resolution: members are qualified by their owning type, calls
 * through `self`/`this` or a Go receiver resolve to the caller's own type, and
 * cross-file calls resolve through the caller's imports. An ambiguous name
 * with nothing in scope stays unresolved rather than guessing.
 * End-to-end precision/recall is measured by tests/goldset.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import { TreeSitterParser } from '../src/indexer/tree-sitter-parser';
import { DatabaseManager } from '../src/db/database';
import { NodeRepository } from '../src/db/node-repository';
import { EdgeRepository } from '../src/db/edge-repository';
import { UpdatePipeline } from '../src/indexer/update-pipeline';
import { createDefaultParser } from '../src/indexer/default-parser';
import { toCanonical } from '../src/utils/paths';

let tmpDir: string;

beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-calls-'));
});

afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

function write(rel: string, src: string): string {
    const file = path.join(tmpDir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, src);
    return file;
}

/** Indexes the files and returns call edges as "caller -> callee" member paths. */
async function indexCalls(files: string[]): Promise<string[]> {
    const manager = new DatabaseManager(':memory:');
    const db = manager.getDb();
    try {
        const pipeline = new UpdatePipeline(db, new NodeRepository(db), new EdgeRepository(db), createDefaultParser());
        (pipeline as any).embeddingManager = { refreshAll: async () => {}, isAvailable: false };
        await pipeline.processBatch(files.map(file_path => ({ event: 'ADD' as const, file_path, commit: 'c' })), 1);
        const prefix = toCanonical(tmpDir) + '/';
        const strip = (q: string) => q.startsWith(prefix) ? q.slice(prefix.length) : q;
        return (db.prepare(`
            SELECT f.qualified_name AS f, t.qualified_name AS t FROM edges e
            JOIN nodes f ON f.id = e.from_id JOIN nodes t ON t.id = e.to_id
            WHERE e.edge_type = 'calls'`).all() as { f: string; t: string }[])
            .map(r => `${strip(r.f)} -> ${strip(r.t)}`).sort();
    } finally {
        manager.dispose();
    }
}

describe('owner-qualified qualified names', () => {
    it('keeps a method and a same-named free function apart (Python)', async () => {
        const file = write('client.py', `def configure():
    return 1

class Client:
    def configure(self):
        return configure()

    def run(self):
        return self.configure()
`);
        const { nodes, edges } = await new TreeSitterParser().parse(file, 'c', 1);
        const qnames = nodes.map(n => n.qualified_name.split('#')[1]).filter(Boolean);
        expect(qnames).toEqual(expect.arrayContaining(['configure', 'client', 'client.configure', 'client.run']));

        const calls = edges.filter(e => e.edge_type === 'calls').map(e => `${e.from_qname.split('#')[1]} -> ${e.to_qname.split('#')[1]}`);
        // Python has no implicit self: a bare call inside a method is the free function.
        expect(calls).toContain('client.configure -> configure');
        expect(calls).toContain('client.run -> client.configure');
    });

    it('qualifies a Go method by its receiver type and resolves calls through the receiver', async () => {
        const file = write('client.go', `package client

func Configure() string { return "free" }

type Client struct{}

func (cl *Client) Configure() string { return Configure() }

func (cl *Client) Run() string { return cl.Configure() }
`);
        const { edges } = await new TreeSitterParser().parse(file, 'c', 1);
        const calls = edges.filter(e => e.edge_type === 'calls').map(e => `${e.from_qname.split('#')[1]} -> ${e.to_qname.split('#')[1]}`);
        expect(calls).toContain('client.configure -> configure');
        expect(calls).toContain('client.run -> client.configure');
    });

    it('resolves a bare Java call to a member of the enclosing class', async () => {
        const file = write('Runner.java', `class Runner {
    static void configure() {}
    void run() { configure(); }
}
`);
        const { edges } = await new TreeSitterParser().parse(file, 'c', 1);
        const call = edges.find(e => e.edge_type === 'calls' && e.from_qname.endsWith('#runner.run'));
        expect(call?.to_qname).toMatch(/#runner\.configure$/);
        expect(call?.dynamic).toBe(false);
    });
});

describe('cross-file call resolution', () => {
    it('resolves a module-qualified call through the caller\'s imports (Rust)', async () => {
        const util = write('src/util.rs', 'pub fn log(m: &str) {}\n');
        const other = write('src/other.rs', 'pub fn log(m: &str) {}\n');
        const main = write('src/main.rs', 'mod util;\nmod other;\n\nfn run() {\n    util::log("x");\n}\n');
        expect(await indexCalls([util, other, main])).toEqual(['src/main.rs#run -> src/util.rs#log']);
    });

    it('resolves a type-qualified call to that type\'s member (Java)', async () => {
        const util = write('Util.java', 'class Util {\n    static void log(String m) {}\n}\n');
        const logger = write('Logger.java', 'class Logger {\n    void log(String m) {}\n}\n');
        const main = write('Main.java', 'class Main {\n    void run() { Util.log("x"); }\n}\n');
        expect(await indexCalls([util, logger, main])).toEqual(['main.java#main.run -> util.java#util.log']);
    });

    it('resolves a call through a typed parameter to that type\'s method, not a same-named module function (Go)', async () => {
        write('go.mod', 'module example.com/m\n');
        const client = write('client/client.go', 'package client\n\nfunc Configure() {}\n\ntype Client struct{}\n\nfunc (c *Client) Configure() {}\n');
        const main = write('main.go', 'package main\n\nimport "example.com/m/client"\n\nfunc Use(c *client.Client) {\n    c.Configure()\n}\n');
        expect(await indexCalls([client, main])).toEqual(['main.go#use -> client/client.go#client.configure']);
    });

    it('resolves a call through a typed parameter (Python, Rust)', async () => {
        const py = write('py/client.py', 'class Client:\n    def configure(self):\n        pass\n');
        const pyMain = write('py/main.py', 'from .client import Client\n\ndef use(c: Client):\n    c.configure()\n');
        const rs = write('rs/client.rs', 'pub struct Client;\n\nimpl Client {\n    pub fn configure(&self) {}\n}\n');
        const rsMain = write('rs/main.rs', 'mod client;\nuse client::Client;\n\nfn use_it(c: &mut Client) {\n    c.configure();\n}\n');
        expect(await indexCalls([py, pyMain, rs, rsMain])).toEqual([
            'py/main.py#use -> py/client.py#client.configure',
            'rs/main.rs#use_it -> rs/client.rs#client.configure',
        ]);
    });

    it('leaves an ambiguous bare name with nothing in scope unresolved', async () => {
        const a = write('a/helpers.py', 'def helper():\n    pass\n');
        const b = write('b/helpers.py', 'def helper():\n    pass\n');
        const c = write('c/main.py', 'def run():\n    helper()\n');
        expect(await indexCalls([a, b, c])).toEqual([]);
    });

    it('does not resolve a call through a variable of unknown type', async () => {
        const util = write('util.py', 'class Logger:\n    def log(self):\n        pass\n\ndef log():\n    pass\n');
        const main = write('main.py', 'from .util import log\n\ndef run(logger):\n    logger.log()\n');
        expect(await indexCalls([util, main])).toEqual([]);
    });
});

describe('annotations across the 4.1 member rename', () => {
    it('moves an annotation from `file#member` to `file#Type.member` only when unambiguous', async () => {
        const file = write('svc.py', `def helper():
    pass

class Client:
    def configure(self):
        pass

    def helper(self):
        pass

class A:
    def run(self):
        pass

class B:
    def run(self):
        pass
`);
        const manager = new DatabaseManager(':memory:');
        const db = manager.getDb();
        try {
            const legacy = (member: string) => `${toCanonical(file)}#${member}`;
            const add = db.prepare("INSERT INTO annotations (node_qname, kind, body) VALUES (?, 'decision', ?)");
            add.run(legacy('configure'), 'moved');      // one new owner: moves
            add.run(legacy('run'), 'ambiguous');        // A.run and B.run: stays
            add.run(legacy('helper'), 'still a symbol'); // free function still exists: stays

            const pipeline = new UpdatePipeline(db, new NodeRepository(db), new EdgeRepository(db), createDefaultParser());
            (pipeline as any).embeddingManager = { refreshAll: async () => {}, isAvailable: false };
            await pipeline.processBatch([{ event: 'ADD', file_path: file, commit: 'c' }], 1);

            const keyOf = (body: string) => (db.prepare('SELECT node_qname FROM annotations WHERE body = ?').get(body) as { node_qname: string }).node_qname;
            expect(keyOf('moved')).toBe(legacy('client.configure'));
            expect(keyOf('ambiguous')).toBe(legacy('run'));
            expect(keyOf('still a symbol')).toBe(legacy('helper'));
        } finally {
            manager.dispose();
        }
    });
    it('moves an annotation over the 4.8 C++ rename: namespaces dropped, `Type::member` read as `Type.member`', async () => {
        const file = write('client.cpp', `namespace gold {
std::string format() { return ""; }
std::string Client::run() { return ""; }
}
void helper() {}
`);
        const manager = new DatabaseManager(':memory:');
        const db = manager.getDb();
        try {
            const key = (member: string) => `${toCanonical(file)}#${member}`;
            const add = db.prepare("INSERT INTO annotations (node_qname, kind, body) VALUES (?, 'decision', ?)");
            add.run(key('gold.format'), 'namespaced');
            add.run(key('gold.client::run'), 'out of line');
            // A symbol deleted since: `client` is not a namespace, so it does not
            // move to the free function of the same name.
            add.run(key('client.helper'), 'deleted');

            const pipeline = new UpdatePipeline(db, new NodeRepository(db), new EdgeRepository(db), createDefaultParser());
            (pipeline as any).embeddingManager = { refreshAll: async () => {}, isAvailable: false };
            await pipeline.processBatch([{ event: 'ADD', file_path: file, commit: 'c' }], 1);

            const keyOf = (body: string) => (db.prepare('SELECT node_qname FROM annotations WHERE body = ?').get(body) as { node_qname: string }).node_qname;
            expect(keyOf('namespaced')).toBe(key('format'));
            expect(keyOf('out of line')).toBe(key('client.run'));
            expect(keyOf('deleted')).toBe(key('client.helper'));
        } finally {
            manager.dispose();
        }
    });
});

describe('receivers typed by assignment, super and inherited calls (4.3.0)', () => {
    const calls = async (name: string, src: string) => {
        const { edges } = await new TreeSitterParser().parse(write(name, src), 'c', 1);
        return edges.filter(e => e.edge_type === 'calls').map(e => e.to_qname);
    };

    it('types C# and Kotlin locals from their construction', async () => {
        expect(await calls('A.cs', 'class A { void F() { var c = new Client(); c.Configure(); Client d = Make(); d.Run(); } }'))
            .toEqual(expect.arrayContaining(['Client.Configure', 'Client.Run']));
        expect(await calls('a.kt', 'fun f() {\n    val c = Client()\n    c.configure()\n}\n')).toContain('Client.configure');
    });

    it('does not type a variable assigned two different types', async () => {
        expect(await calls('two.py', 'def f(on):\n    if on:\n        c = A()\n    else:\n        c = B()\n    c.run()\n')).toContain('c.run');
        expect(await calls('two2.py', 'def f(on):\n    c = A()\n    if on:\n        c = B()\n    c.run()\n')).toContain('c.run');
        // One after the other it is the last one.
        expect(await calls('two3.py', 'def f():\n    c = A()\n    c = B()\n    c.run()\n')).toContain('B.run');
    });

    it('resolves a member on the type the caller sees, not a same-named type elsewhere', async () => {
        // `parser.Header` subclasses `list`, so `append` is list.append. Another
        // module also defines a `Header` class with an `append` method; it must
        // not be chosen just because the names match.
        const parser = write('pkg/parser.py', 'class TokenList(list):\n    pass\n\nclass Header(TokenList):\n    pass\n');
        const other = write('pkg/header.py', 'class Header:\n    def append(self, s):\n        pass\n');
        const init = write('pkg/__init__.py', '');
        const main = write('pkg/registry.py', 'from . import parser\n\ndef fold():\n    h = parser.Header()\n    h.append(1)\n');
        expect(await indexCalls([parser, other, init, main])).toEqual(['pkg/registry.py#fold -> pkg/parser.py#header']);
    });

    it('resolves a member inherited across files and levels', async () => {
        const base = write('lib/base.py', 'class Base:\n    def save(self):\n        pass\n');
        const mid = write('lib/mid.py', 'from .base import Base\n\nclass Mid(Base):\n    pass\n');
        const leaf = write('lib/leaf.py', 'from .mid import Mid\n\nclass Leaf(Mid):\n    def run(self):\n        self.save()\n');
        const init = write('lib/__init__.py', '');
        expect(await indexCalls([base, mid, leaf, init])).toEqual(['lib/leaf.py#leaf.run -> lib/base.py#base.save']);
    });
});

describe('receivers typed by fields and call results (4.4.0)', () => {
    const calls = async (name: string, src: string) => {
        const { edges } = await new TreeSitterParser().parse(write(name, src), 'c', 1);
        return edges.filter(e => e.edge_type === 'calls').map(e => e.to_qname);
    };

    it('types C# and Kotlin fields', async () => {
        expect(await calls('A.cs', 'class A {\n  private Client client = new Client();\n  void F() { client.Configure(); }\n}\n')).toContain('Client.Configure');
        expect(await calls('a.kt', 'class A {\n    private val client = Client()\n    fun f() {\n        client.configure()\n    }\n}\n')).toContain('Client.configure');
    });

    it('records a local assigned from a call as that call\'s result', async () => {
        expect(await calls('r.py', 'def f():\n    c = make_client()\n    c.configure()\n')).toContain('make_client().configure');
        expect(await calls('r.go', 'package r\n\nfunc F() {\n\tc := pkg.New()\n\tc.Configure()\n}\n')).toContain('pkg.New().Configure');
    });

    it('keeps an attribute of unknown type as self.<attr>, never a module path', async () => {
        expect(await calls('u.py', 'class A:\n    def f(self):\n        self.client.configure()\n')).toContain('self.client.configure');
    });

    it('resolves a chained call through the inner call\'s declared return type', async () => {
        const client = write('svc/client.py', 'class Client:\n    def configure(self):\n        pass\n');
        const factory = write('svc/factory.py', 'from .client import Client\n\ndef make() -> Client:\n    return Client()\n\ndef run():\n    make().configure()\n');
        const init = write('svc/__init__.py', '');
        expect(await indexCalls([client, factory, init])).toEqual([
            'svc/factory.py#make -> svc/client.py#client',
            'svc/factory.py#run -> svc/client.py#client.configure',
            'svc/factory.py#run -> svc/factory.py#make',
        ]);
    });
});

describe('generic bounds, element types and receiver shadowing (4.6.0)', () => {
    const calls = async (name: string, src: string) => {
        const { edges } = await new TreeSitterParser().parse(write(name, src), 'c', 1);
        return edges.filter(e => e.edge_type === 'calls').map(e => `${e.from_qname.split('#')[1]} -> ${e.to_qname.includes('#') ? e.to_qname.split('#')[1] : e.to_qname}`);
    };

    it('reads element types of collection types', async () => {
        const { elementType } = await import('../src/indexer/tree-sitter-parser');
        expect(elementType('list[Repo]')).toBe('Repo');
        expect(elementType('typing.Sequence[Repo]')).toBe('Repo');
        expect(elementType('List<Client>')).toBe('Client');
        expect(elementType('&[Client]')).toBe('Client');
        expect(elementType('&mut Vec<Client>')).toBe('Client');
        expect(elementType('[]*client.Client')).toBe('Client');
        expect(elementType('map[string]*Client')).toBe('Client');
        expect(elementType('int')).toBeUndefined();
    });

    it('lets a loop variable shadow a Go receiver of the same name', async () => {
        expect(await calls('g.go', 'package g\n\ntype G struct{ Items []Item }\n\nfunc (g *G) Run() {\n\tfor _, g := range g.Items {\n\t\tg.Run()\n\t}\n}\n'))
            .toContain('g.run -> Item.Run');
    });

    it('keeps `self` reassigned in __new__ as the class instance', async () => {
        expect(await calls('n.py', 'class H(str):\n    def __new__(cls, v):\n        self = str.__new__(cls, v)\n        self.init()\n        return self\n\n    def init(self):\n        pass\n'))
            .toContain('h.__new__ -> h.init');
    });
});

describe('local collections, element access, TypeVar and Kotlin/C# bounds (4.7.0)', () => {
    const calls = async (name: string, src: string) => {
        const { edges } = await new TreeSitterParser().parse(write(name, src), 'c', 1);
        return edges.filter(e => e.edge_type === 'calls').map(e => e.to_qname);
    };

    it('types a receiver through Kotlin and C# type parameter bounds', async () => {
        expect(await calls('p.kt', 'fun <R : Repo> persist(r: R) {\n    r.save()\n}\n')).toContain('Repo.save');
        expect(await calls('P.cs', 'class P {\n  void Persist<R>(R r) where R : IRepo { r.Save(); }\n}\n')).toContain('IRepo.Save');
    });

    it('takes the value type of a map, and leaves element access on a collection of unknown type alone', async () => {
        const out = await calls('u.py', 'def f(d: dict[str, Repo], x):\n    x[0].save()\n    d["k"].save()\n');
        expect(out).toEqual(['x[0].save', 'Repo.save']);
    });

    it('takes the value type for Map.get, never the key type, and nothing for Optional.get', async () => {
        const out = await calls('M.java', 'class M {\n  void f(java.util.Map<String, Client> m, java.util.Optional<Client> o) { m.get("k").run(); o.get().run(); }\n}\n');
        expect(out).toEqual(expect.arrayContaining(['Client.run', 'o.get().run']));
        expect(out).not.toContain('String.run');
    });
});

describe('PHP, C#, Kotlin and C++ receivers (4.8.0)', () => {
    const parsed = async (name: string, src: string) => {
        const { nodes, edges } = await new TreeSitterParser().parse(write(name, src), 'c', 1);
        const member = (q: string) => q.includes('#') ? q.slice(q.indexOf('#') + 1) : q;
        return {
            nodes: nodes.map(n => `${member(n.qualified_name)}:${n.language}`),
            calls: edges.filter(e => e.edge_type === 'calls').map(e => member(e.to_qname)),
        };
    };

    it('types PHP receivers: parameters, $this, typed and promoted properties, new, parent and static', async () => {
        const { calls } = await parsed('Main.php', `<?php
class Main extends Base {
    private Repo $repo;
    public function __construct(private ?Client $client) {}
    public function a(Client $c) { $c->configure(); $this->client->run(); $this->repo->save(); }
    public function b() { $o = new Client(); $o->run(); $o?->stop(); }
    public function c() { parent::setup(); self::make(); static::make(); Util::format(1); $this->a(null); }
    public static function make() {}
}`);
        expect(calls).toEqual(expect.arrayContaining([
            'Client.configure', 'Client.run', 'Repo.save', 'Client.stop', 'Base.setup', 'Util.format',
            'main.make', 'main.a'
        ]));
        expect(calls.filter(c => c === 'main.make')).toHaveLength(2);
    });

    it('types C# base calls and foreach variables', async () => {
        const { calls } = await parsed('A.cs', 'class A : Base { void F(List<Client> cs) { foreach (var c in cs) { c.Run(); } foreach (Repo r in Rs()) { r.Save(); } base.Setup(); } }');
        expect(calls).toEqual(expect.arrayContaining(['Client.Run', 'Repo.Save', 'Base.Setup']));
    });

    it('qualifies Kotlin object members and types constructor properties and loop variables', async () => {
        const { nodes, calls } = await parsed('Main.kt', `object Util {
    fun format(n: Int): String = "#"
}
class Main(private val repo: Repo, plain: Client) : Base(), Runner {
    fun f(cs: List<Client>) {
        for (c in cs) { c.configure() }
        repo.save()
        plain.run()
    }
}
`);
        expect(nodes).toEqual(expect.arrayContaining(['util:kotlin', 'util.format:kotlin', 'main:kotlin']));
        // One node per class, however many supertypes it lists.
        expect(nodes.filter(n => n === 'main:kotlin')).toHaveLength(1);
        expect(calls).toEqual(expect.arrayContaining(['Client.configure', 'Repo.save']));
        // A constructor parameter without val/var is not a property.
        expect(calls).not.toContain('Client.run');
    });

    it('resolves a bare Kotlin call to a top-level function or class when the type has no such member', async () => {
        const util = write('util.kt', 'fun configure(): String = "free"\nclass Client {\n    fun configure(): String = "member"\n}\nclass Other {\n    fun helper() {}\n}\n');
        const main = write('main.kt', 'class Main {\n    fun f() {\n        configure()\n        val c = Client()\n        helper()\n    }\n}\n');
        const out = await indexCalls([util, main]);
        expect(out).toContain('main.kt#main.f -> util.kt#configure');
        expect(out).toContain('main.kt#main.f -> util.kt#client');
        // `helper()` is `this.helper()`: never another type's member.
        expect(out.filter(e => e.endsWith('#other.helper'))).toEqual([]);
    });

    it('routes a C++ header to C++ and qualifies out-of-line methods by their class', async () => {
        const { nodes } = await parsed('client.h', 'namespace gold {\nclass Client {\npublic:\n    virtual void save() = 0;\n    void run();\n};\n}\n');
        expect(nodes).toEqual(expect.arrayContaining(['client:cpp', 'client.save:cpp']));
        // A declaration with a body elsewhere is not a symbol; only a pure virtual one is.
        expect(nodes).not.toContain('client.run:cpp');
        const c = await parsed('util.h', '#pragma once\nint add(int a, int b);\nstruct point { int x; };\n');
        // A header with nothing C++ in it stays C.
        expect(c.nodes.some(n => n.endsWith('util.h:c'))).toBe(true);
        const impl = await parsed('client.cpp', '#include "client.h"\nnamespace gold {\nClient* Client::make() { return nullptr; }\nvoid Client::run() { this->make(); }\n}\n');
        expect(impl.nodes).toEqual(expect.arrayContaining(['client.make:cpp', 'client.run:cpp']));
    });

    it('types C++ parameters, locals, pointers and range loops, and skips macros', async () => {
        const { calls } = await parsed('main.cpp', `void f(Client& c, Repo* r, const std::vector<Client>& cs) {
    c.configure();
    r->save();
    Client other;
    other.run();
    auto p = new Repo();
    p->load();
    for (const auto& x : cs) { x.stop(); }
    INIT(c, 1);
}`);
        expect(calls).toEqual(expect.arrayContaining(['Client.configure', 'Repo.save', 'Client.run', 'Repo.load', 'Client.stop']));
        expect(calls).not.toContain('INIT');
    });

    it('resolves C++ calls to out-of-line definitions through the including file', async () => {
        const header = write('src/client.h', 'class Base {\npublic:\n    virtual void setup();\n};\nclass Client : public Base {\npublic:\n    void configure();\n    void setup();\n};\n');
        const impl = write('src/client.cpp', '#include "client.h"\nvoid Base::setup() {}\nvoid Client::configure() {}\nvoid Client::setup() { Base::setup(); }\n');
        // A same-named class elsewhere, in a file that does not include the header.
        const other = write('other/client.cpp', 'class Client {\n    void configure() {}\n};\n');
        const main = write('app/main.cpp', '#include "../src/client.h"\nvoid use(Client& c) { c.configure(); }\n');
        const out = await indexCalls([header, impl, other, main]);
        expect(out).toContain('app/main.cpp#use -> src/client.cpp#client.configure');
        expect(out).toContain('src/client.cpp#client.setup -> src/client.cpp#base.setup');
        expect(out.filter(e => e.includes('other/'))).toEqual([]);
    });
});

describe('precision fixes from real projects (4.9.0)', () => {
    it('reads a class declared with an export macro, and skips forward declarations', async () => {
        const { nodes } = await new TreeSitterParser().parse(write('iterator.h',
            'namespace leveldb {\nclass Options;\nclass LEVELDB_EXPORT Iterator {\n public:\n  virtual bool Valid() const = 0;\n};\n}\n'), 'c', 1);
        const members = nodes.map(n => n.qualified_name.slice(n.qualified_name.indexOf('#') + 1));
        expect(members).toEqual(expect.arrayContaining(['iterator', 'iterator.valid']));
        expect(members).not.toContain('options');
        expect(members).not.toContain('leveldb_export');
        // Blanking keeps line numbers.
        expect(nodes.find(n => n.qualified_name.endsWith('#iterator'))!.start_line).toBe(3);
    });

    it('does not resolve a lowercase call to a class of the same name', async () => {
        const env = write('env.h', 'class Env {\n public:\n  void Run();\n};\n');
        const user = write('user.cpp', '#include "env.h"\nEnv* env() { return nullptr; }\nvoid f() { env(); }\nvoid g() { Env(); }\n');
        const out = await indexCalls([env, user]);
        expect(out).toContain('user.cpp#f -> user.cpp#env');
        expect(out).toContain('user.cpp#g -> env.h#env');
        expect(out.filter(e => e.startsWith('user.cpp#f') && e.endsWith('env.h#env'))).toEqual([]);
    });

    it('keeps a nested type apart from a top-level type of the same name', async () => {
        const iter = write('iterator.h', 'class Iterator {\n public:\n  virtual bool Valid() const = 0;\n};\n');
        const skip = write('skiplist.h', 'template <typename K>\nclass SkipList {\n public:\n  class Iterator {\n   public:\n    bool Valid() const;\n  };\n};\ntemplate <typename K>\ninline bool SkipList<K>::Iterator::Valid() const { return true; }\n');
        const user = write('user.cpp', '#include "iterator.h"\n#include "skiplist.h"\nvoid a(Iterator* it) { it->Valid(); }\nvoid b() { SkipList<int>::Iterator it; it.Valid(); }\n');
        const out = await indexCalls([iter, skip, user]);
        expect(out).toContain('user.cpp#a -> iterator.h#iterator.valid');
        expect(out).toContain('user.cpp#b -> skiplist.h#skiplist.iterator.valid');
        expect(out).not.toContain('user.cpp#a -> skiplist.h#skiplist.iterator.valid');
        expect(out).not.toContain('user.cpp#b -> iterator.h#iterator.valid');
    });

    it('finds a quoted include through the project include path and reads field types from it', async () => {
        const header = write('include/lib/repo.h', 'class Repo {\n public:\n  virtual void Save() = 0;\n};\n');
        const svcH = write('src/svc/service.h', '#include "lib/repo.h"\nclass Service {\n public:\n  void Serve();\n private:\n  Repo* repo_;\n};\n');
        const svc = write('src/svc/service.cc', '#include "svc/service.h"\nvoid Service::Serve() { repo_->Save(); }\n');
        const out = await indexCalls([header, svcH, svc]);
        expect(out).toContain('src/svc/service.cc#service.serve -> include/lib/repo.h#repo.save');
    });

    it('reads a Kotlin class whose primary constructor starts on its own line', async () => {
        const src = 'class CodeBlock\nprivate constructor(internal val parts: List<String>) {\n  fun f() { for (i in 0..<parts.size) { g(0b0101) } }\n  fun g(n: Int) {}\n}\nfun after() {}\n';
        const { nodes, edges } = await new TreeSitterParser().parse(write('CodeBlock.kt', src), 'c', 1);
        const at = (member: string) => nodes.find(n => n.qualified_name.endsWith(`#${member}`));
        expect(at('codeblock')).toBeDefined();
        expect(at('codeblock.f')!.start_line).toBe(3);
        // Lines after the rewritten header keep their numbers.
        expect(at('after')!.start_line).toBe(6);
        expect(edges.filter(e => e.edge_type === 'calls').map(e => e.to_qname.slice(e.to_qname.indexOf('#') + 1))).toContain('codeblock.g');
    });

    it('drops calls at file scope inside a region the grammar could not parse', async () => {
        const { edges } = await new TreeSitterParser().parse(write('Spec.kt',
            'class Spec {\n  public class Builder internal constructor(\n    val name: String,\n  ) :\n    Holder.Builder<Builder> {\n    fun build() = Spec()\n  }\n}\n'), 'c', 1);
        const fileLevel = edges.filter(e => e.edge_type === 'calls' && !e.from_qname.includes('#'));
        expect(fileLevel).toEqual([]);
    });
});

describe('C/C++ visibility (4.9.0)', () => {
    it('reads static functions, anonymous namespaces and access sections as visibility', async () => {
        const { nodes } = await new TreeSitterParser().parse(write('v.cpp', `static void helper() {}
namespace {
void hidden() {}
}
namespace api {
void open() {}
}
class Box {
  void implicitPrivate() {}
 public:
  void put() {}
  static void make() {}
 protected:
  void guard() {}
};
struct Pod {
  void open() {}
};
void Box::outOfLine() {}
`), 'c', 1);
        const vis = Object.fromEntries(nodes.map(n => [n.qualified_name.slice(n.qualified_name.indexOf('#') + 1), n.visibility]));
        expect(vis).toMatchObject({
            helper: 'private', hidden: 'private', open: 'public',
            'box.implicitprivate': 'private', 'box.put': 'public', 'box.make': 'public', 'box.guard': 'protected',
            'pod.open': 'public', 'box.outofline': 'public'
        });
    });
});
