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
        manager.close?.();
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
            manager.close?.();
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
        expect(await calls('two.py', 'def f():\n    c = A()\n    c = B()\n    c.run()\n')).toContain('c.run');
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

    it('leaves element access on a collection of unknown or non-collection type alone', async () => {
        const out = await calls('u.py', 'def f(d: dict[str, Repo], x):\n    x[0].save()\n    d["k"].save()\n');
        expect(out).toContain('x[0].save');
        expect(out).toContain('d["k"].save');
    });

    it('does not take Map.get or Optional.get for an element', async () => {
        const out = await calls('M.java', 'class M {\n  void f(java.util.Map<String, Client> m, java.util.Optional<Client> o) { m.get("k").run(); o.get().run(); }\n}\n');
        expect(out).toContain('m.get("k").run');
        expect(out).toContain('o.get().run');
    });
});
