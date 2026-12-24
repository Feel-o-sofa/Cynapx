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
import { parseSearchQuery } from '../src/db/symbol-search';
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
    add('src/indexer/language-registry.ts', 'file');
    add('src/indexer/language-registry.ts#languageregistry', 'class');
    for (let i = 0; i < 12; i++) add(`src/misc/registry${i}.ts#registry${i}`, 'function', { fan_in: 50 });
    add('src/misc/odd.ts#100%', 'function');
    add('src/mail/post.ts#deliver', 'function', { fan_in: 3 });
    add('src/mail/post.ts#inherit', 'function', { docstring: 'Lets one deliver what another left, a letter for the neighbour.' });
    add('tests/post.test.ts#testdeliverlettertoneighbour', 'function');
    add('src/mail/hub.ts#dispatch', 'function');
    add('src/mail/hub.ts#dispatchlater', 'function');
    add('tests/post.test.ts#testhubdispatch', 'function');
    add('src/mail/again.ts#redispatch', 'function', { fan_in: 9, docstring: 'Has the hub dispatch it once more.' });
    add('src/server/boot.ts#probe', 'function', { docstring: '서버가 이미 수신 중인지 빠르게 체크한다.' });
    add('src/server/boot.ts#halt', 'function', { docstring: '서버 종료는 레지스트리가 담당한다.' });
    add('src/server/boot.ts#locate', 'function', { docstring: '위로 올라가며 run.py 를 찾는다.' });
    add('src/misc/odd.ts#a_b', 'function');
    add('src/misc/odd.ts#axb', 'function');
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

    it('goes on to symbols with some of the words when only a test or a description has all', () => {
        const found = top('deliver letter to neighbour');
        expect(found[0]).toBe('src/mail/post.ts#inherit');
        expect(found.slice(1, 3).sort()).toEqual(['src/mail/post.ts#deliver', 'tests/post.test.ts#testdeliverlettertoneighbour']);
        // A name with every word answers the question: nothing is added.
        expect(top('calculate file checksum')).toEqual(['src/utils/checksum.ts#calculatefilechecksum']);
    });

    it('finds the words of a question inside names, without their endings, the rare ones first', () => {
        expect(top('where are the canonicals registered')[0]).toBe('src/utils/paths.ts#tocanonical');
        expect(top('how is a neighbour redispatched when it failed')[0]).toBe('src/mail/again.ts#redispatch');
    });

    it.each([
        ['서버를 종료하는 곳', 'halt'], ['종료를 담당하는 함수는 어디', 'halt'], ['수신을 체크하는 코드', 'probe'], ['run.py를 찾는다', 'locate'],
        ['tocanonical은 무엇을 하는 함수', 'tocanonical'], ['종료하는 곳', 'halt'], ['서버에서는 언제 종료하나요?', 'halt'], ['수신된 것을 체크합니다', 'probe'],
    ])('finds the words of a Korean question without their particles: %s', (query, name) => {
        expect(top(query)[0].split('#')[1]).toBe(name);
    });

    it.each([
        ['서버에서는 요청을 어떻게 라우팅하나요', ['서버', '요청', '라우팅']], ['설정 파일들을', ['설정', '파일']], ['JSON을 파싱된 객체로 변환', ['json', '파싱', '객체', '변환']],
        ['에러가 발생했을 때', ['에러', '발생']], ['캐시TTL', ['캐시', 'ttl']], ['에러 코드 매핑', ['에러', '코드', '매핑']], ['권한 제한', ['권한', '제한']], ['의', ['의']],
    ])('takes the words of a Korean question apart: %s', (query, terms) => {
        expect(parseSearchQuery(query).terms).toEqual(terms);
    });

    it('does not hide the code behind a row of long sections', () => {
        const text = 'The zeppelin moors at the mast. '.repeat(40);
        for (const n of ['one', 'two', 'three', 'four']) add(`docs/plan.md#${n}`, 'section', { language: 'markdown', docstring: `${text} mooring ${n}` });
        add('src/ship.ts#tie', 'function', { docstring: 'Moors the zeppelin' });
        add('src/ship.ts#untie', 'function', { docstring: 'Lets the zeppelin go' });
        const found = repo.searchSymbols('zeppelin mooring mast', 10).map(r => r.symbol_type);
        expect(found).toEqual(['section', 'function', 'section', 'function', 'section', 'section']);
        expect(repo.searchSymbols('zeppelin mooring mast', 10, { symbol_type: 'section' })).toHaveLength(4);
    });

    it('takes file.function for the name of that function', () => {
        expect(top('hub.dispatch')[0]).toBe('src/mail/hub.ts#dispatch');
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
    });

    it('lists longer names with the word in them beside the symbol named so', () => {
        add('src/pool.ts#manager', 'function', { fan_in: 9 });
        add('src/pool.ts#lockmanager', 'class');
        add('src/pool.ts#pool.managerof', 'method');
        const found = top('manager', 10);
        expect(found[0]).toBe('src/pool.ts#manager');
        expect(found).toEqual(expect.arrayContaining(['src/pool.ts#lockmanager', 'src/pool.ts#pool.managerof']));
        expect(repo.searchSymbols('manager', 10, { symbol_type: 'class' }).map(r => r.symbol_type)).toEqual(['class']);
    });

    it('still honours the symbol_type filter', () => {
        const r = repo.searchSymbols('checksum', 10, { symbol_type: 'file' });
        expect(r.map(x => x.symbol_type)).toEqual(['file']);
    });

    it('puts a typo in one of two words before the OR of the words', () => {
        expect(top('languge registry')[0]).toBe('src/indexer/language-registry.ts#languageregistry');
    });

    it('ignores question words such as how, are and the', () => {
        expect(top('how to calculate the checksum')[0]).toBe('src/utils/checksum.ts#calculatechecksum');
    });

    it('searches text with no letter or digit literally, not as a wildcard', () => {
        expect(top('%')).toEqual(['src/misc/odd.ts#100%']);
        expect(top('_')).toEqual(['src/misc/odd.ts#a_b']);
        expect(top('==')).toEqual([]);
    });

    it('takes hostile input without throwing', () => {
        const hostile = ['"', "'", '*', '(', ')', '^', ':', '-', '{}', '{', '}', 'a AND', 'NOT', 'OR', 'NEAR', 'NEAR(a b)', 'a NEAR b',
            'x:y', '^x', '-x', '"a" "b', '\0', 'a\0b', '\ud800', 'ab\udc00cd', '%', '_', '\\', '#', '$', '==', 'zzzz qqqq',
            'a'.repeat(5000), 'ab '.repeat(2000), 'AND OR NOT NEAR', '((((', '"'.repeat(500), '체크섬', '🙂'];
        for (const q of hostile) {
            expect(() => repo.searchSymbols(q, 5), JSON.stringify(q.slice(0, 20))).not.toThrow();
        }
        expect(() => repo.searchSymbols('a\u0000b', 5)).not.toThrow();
    });

    it('lets a database error through instead of answering "nothing found"', () => {
        const db = new Database(':memory:');
        db.close();
        expect(() => new NodeRepository(db).searchSymbols('anything')).toThrow();
    });
});
