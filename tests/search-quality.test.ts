/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 *
 * Keyword search must find the symbol an agent means from the ways an agent
 * writes it, on a small in-memory index whose names are lowercased as stored.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import Database from 'better-sqlite3';
import * as path from 'path';
import * as fs from 'fs';
import { NodeRepository } from '../src/db/node-repository';
import { CodeNode, SymbolType } from '../src/types';

const R = 'c:/work/proj/';
let repo: NodeRepository;

function add(qn: string, type: SymbolType, extra: Partial<CodeNode> = {}): void {
    repo.createNode({
        qualified_name: R + qn, symbol_type: type, language: 'typescript',
        file_path: 'C:\\work\\proj\\' + qn.split('#')[0].replace(/\//g, '\\'),
        start_line: 1, end_line: 5, visibility: 'public', is_generated: false,
        last_updated_commit: 'abc', version: 1, ...extra,
    } as CodeNode);
}

function top(query: string, n = 5): string[] {
    return repo.searchSymbols(query, n).map(r => r.qualified_name.slice(R.length));
}

beforeAll(() => {
    const db = new Database(':memory:');
    const schema = fs.readFileSync(path.resolve(__dirname, '../schema/schema.sql'), 'utf8')
        .split(';').filter(s => !s.includes('vec0')).join(';');
    db.exec(schema);
    repo = new NodeRepository(db);
    add('src/utils/checksum.ts', 'file');
    add('src/utils/checksum.ts#calculatechecksum', 'function', { fan_in: 5 });
    add('src/utils/checksum.ts#calculatefilechecksum', 'function');
    add('src/graph/graph-engine.ts', 'file');
    add('src/graph/graph-engine.ts#graphengine', 'class', {
        docstring: 'GraphEngine walks the graph. It keeps a least recently used cache.',
    });
    add('src/graph/graph-engine.ts#graphengine.traverse', 'method');
    add('src/graph/graph-engine.ts#graphengine.getnodebyid', 'method');
    add('tests/graph-engine.test.ts#fakegraphengine', 'function');
    add('src/utils/paths.ts', 'file');
    add('src/utils/paths.ts#tocanonical', 'function');
});

describe('search_symbols keyword search', () => {
    it('keeps exact, wrong-case and Type.method queries on top', () => {
        expect(top('calculateChecksum')[0]).toBe('src/utils/checksum.ts#calculatechecksum');
        expect(top('CALCULATECHECKSUM')[0]).toBe('src/utils/checksum.ts#calculatechecksum');
        expect(top('GraphEngine')[0]).toBe('src/graph/graph-engine.ts#graphengine');
        expect(top('GraphEngine.traverse')[0]).toBe('src/graph/graph-engine.ts#graphengine.traverse');
    });

    it('finds words that are parts of one lowercased identifier, in any order', () => {
        expect(top('calculate checksum')).toContain('src/utils/checksum.ts#calculatechecksum');
        expect(top('node by id get')[0]).toBe('src/graph/graph-engine.ts#graphengine.getnodebyid');
    });

    it('reads snake_case and trailing parentheses as the identifier', () => {
        expect(top('get_node_by_id')[0]).toBe('src/graph/graph-engine.ts#graphengine.getnodebyid');
        expect(top('GraphEngine.traverse()')[0]).toBe('src/graph/graph-engine.ts#graphengine.traverse');
        expect(top('calculateChecksum(filePath)')[0]).toBe('src/utils/checksum.ts#calculatechecksum');
    });

    it('finds a file by a path in either slash style, and a symbol in it', () => {
        expect(top('src/utils/paths.ts')[0]).toBe('src/utils/paths.ts');
        expect(top('src\\utils\\paths.ts')[0]).toBe('src/utils/paths.ts');
        expect(top('paths.ts#toCanonical')[0]).toBe('src/utils/paths.ts#tocanonical');
        expect(top('paths toCanonical')[0]).toBe('src/utils/paths.ts#tocanonical');
    });

    it('finds a symbol from its docstring words, and a partial name', () => {
        expect(top('least recently used cache')).toEqual(['src/graph/graph-engine.ts#graphengine']);
        expect(top('calcul')[0]).toBe('src/utils/checksum.ts#calculatechecksum');
    });

    it('ranks the real class above a test double with the name inside', () => {
        expect(top('graphengine')[0]).toBe('src/graph/graph-engine.ts#graphengine');
        expect(top('graph engine fake')[0]).toBe('tests/graph-engine.test.ts#fakegraphengine');
    });

    it('survives a small typo and a Korean word beside an identifier, and never throws', () => {
        expect(top('calcualtechecksum')[0]).toBe('src/utils/checksum.ts#calculatechecksum');
        expect(top('체크섬 calculateChecksum')[0]).toBe('src/utils/checksum.ts#calculatechecksum');
        for (const q of ['"', "'", '*', '(', ')', 'a AND', 'NOT', '%', '_', '\\', '#', 'zzzz qqqq']) {
            expect(() => repo.searchSymbols(q, 5)).not.toThrow();
        }
        expect(top('%')).toEqual([]);
    });

    it('still honours the symbol_type filter', () => {
        const r = repo.searchSymbols('checksum', 10, { symbol_type: 'file' });
        expect(r.map(x => x.symbol_type)).toEqual(['file']);
    });
});
