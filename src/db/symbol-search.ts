/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 *
 * Keyword search over the symbol index, as an AI agent writes queries: the
 * query is split into words, candidates come from cheap tiers (exact name, FTS
 * prefix, substring, docstring, nearest name) and are ranked by how the name
 * matches. Everything here is query-side; the schema is untouched.
 */
import type { Database } from 'better-sqlite3';
import type { SymbolType, Visibility } from '../types';

type NodeRow = Record<string, unknown>;

export interface SymbolSearchFilters {
    symbol_type?: SymbolType;
    language?: string;
    visibility?: Visibility;
}

export interface ParsedQuery {
    /** Lowercase words: camelCase, snake_case, paths and punctuation all split. */
    terms: string[];
    /** The query as one identifier ("calculate_checksum" gives "calculatechecksum"). */
    joined: string;
    /** The query as a lowercase forward-slash path or `path#symbol` suffix. */
    pathKey: string;
}

const MAX_TERMS = 8;
const MAX_TERM_LENGTH = 100;
const MAX_QUERY_LENGTH = 1000;
const MAX_NEAREST = 200;
/** Up to this many symbols, each is looked at for the words of a question. */
const MAX_WORD_SCAN = 20_000;
/** The nearest-name scan reads at most this many names, so its cost stays bounded on huge indexes. */
const MAX_NEAREST_SCAN = 250_000;

/** Words that carry no meaning in a question such as "how are annotations rekeyed". */
const STOP_WORDS = new Set(['how', 'are', 'is', 'the', 'a', 'an', 'for', 'of', 'to', 'in', 'on', 'and', 'or', 'do', 'does', 'what', 'where', 'which',
    'when', 'with', 'that', 'this', 'it', 'its', 'from', 'by', 'be', 'as', 'if', 'than', 'was', 'were', 'has', 'have', 'will', 'can', 'should', 'no', 'not',
    '곳', '것', '때', '함수', '부분', '어디', '어디서', '어떻게', '언제', '무엇', '있는', '있는지', '하나요', '및']);

/** Korean particles, several of which may follow each other: `서버를`, `서버에서는`, `파일들을`. */
const KOREAN_PARTICLE = /(?:에서|에게|으로|부터|까지|처럼|보다|이나|마다|를|을|은|는|이|가|의|에|로|와|과|도|만|들)$/;
/** What makes a verb of a noun, in the forms of a question or a remark: `종료하는`, `파싱된`, `생성할`, `종료하나요`, `발생했을`. */
const KOREAN_VERB = /(?:(?:하|되|시키)(?:는지|는|기|고|면|며|여|다|나요|지)?|합니다|됩니다|합니까|됩니까|한다|된다|한|된|할|될|함|됨|(?:했|됐|되었|하였)(?:을|는지|다|던|나요|습니다)?|해|돼|해서|돼서|해요|돼요|시켜|인지|인가요)(?:주세요|줘)?(?:곳|것)?$/;

/**
 * A Korean word without its particles and verb endings, two syllables at least. A stem is looked for as a part
 * of a text, so a cut too many (`매크로` to `매크`) still finds the word; one too few finds nothing.
 */
function koreanStem(word: string): string {
    const cut = (from: string, ending: RegExp) => { const to = from.replace(ending, ''); return to.length >= 2 ? to : from; };
    let stem = cut(word, KOREAN_VERB);
    if (stem !== word) return stem;
    for (let i = 0; i < 3; i++) stem = cut(stem, KOREAN_PARTICLE);
    return stem;
}

export function parseSearchQuery(query: string): ParsedQuery {
    // "executeTool()" and "calculateChecksum(file)" name the function, not its arguments.
    const norm = query.slice(0, MAX_QUERY_LENGTH)
        .replace(/\([^)]*\)?/g, ' ').replace(/[*"']/g, '').replace(/\\/g, '/').trim();
    const split = norm
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .replace(/([a-z0-9])(?=[가-힣])/gi, '$1 ').replace(/([가-힣])(?=[a-z0-9])/gi, '$1 ') // `run.py를`, `캐시TTL`
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter(t => t.length > 0)
        .map(t => /^[가-힣]+$/.test(t) ? koreanStem(t) : t.slice(0, MAX_TERM_LENGTH));
    const unique = [...new Set(split)];
    // A particle on its own is what was written after a Latin word: `JSON을`.
    const meaningful = unique.filter(t => !STOP_WORDS.has(t) && !(t.length <= 2 && t.replace(KOREAN_PARTICLE, '') === ''));
    const terms = (meaningful.length > 0 ? meaningful : unique).slice(0, MAX_TERMS);
    const hash = norm.lastIndexOf('#');
    const namePart = hash >= 0 ? norm.slice(hash + 1) : (norm.includes('/') ? '' : norm);
    const joined = namePart.toLowerCase().replace(/[^\p{L}\p{N}.]+/gu, '').replace(/^\.+|\.+$/g, '').slice(0, MAX_TERM_LENGTH);
    const pathKey = norm.toLowerCase().replace(/\s+/g, '');
    return { terms, joined, pathKey };
}

/** What a word is worth that `count` of `total` symbols have. */
const rarity = (count: number, total: number): number => Math.log(1 + total / (1 + count));

/** `annotations`, `renamed`, `caching` without their ending, to be found in `annotation`, `rename`, `cache`. */
export function stemOf(term: string): string {
    const stem = /^[a-z]+$/.test(term) ? term.replace(/(?:ing|ed|es|s)$/, '') : term;
    return stem.length >= 4 && !/ss$/.test(term) ? stem : term;
}

export function escapeLike(text: string): string {
    return text.replace(/[\\%_]/g, '\\$&');
}

// Rows of the edit-distance table, reused: the nearest-name scan calls this once per symbol.
const ROW_SIZE = MAX_TERM_LENGTH * 2 + 8;
let prevRow = new Uint16Array(ROW_SIZE);
let curRow = new Uint16Array(ROW_SIZE);

/** Edit distance, giving up (returning max + 1) once it must exceed `max`. */
export function boundedEditDistance(a: string, b: string, max: number): number {
    if (Math.abs(a.length - b.length) > max) return max + 1;
    if (b.length >= ROW_SIZE) return max + 1;
    for (let j = 0; j <= b.length; j++) prevRow[j] = j;
    for (let i = 1; i <= a.length; i++) {
        curRow[0] = i;
        let rowMin = i;
        const ca = a.charCodeAt(i - 1);
        for (let j = 1; j <= b.length; j++) {
            const sub = prevRow[j - 1] + (ca === b.charCodeAt(j - 1) ? 0 : 1);
            const v = Math.min(prevRow[j] + 1, curRow[j - 1] + 1, sub);
            curRow[j] = v;
            if (v < rowMin) rowMin = v;
        }
        if (rowMin > max) return max + 1;
        const t = prevRow; prevRow = curRow; curRow = t;
    }
    return prevRow[b.length];
}

function nameOf(row: NodeRow): string {
    const qn = String(row.qualified_name).toLowerCase();
    return String(row.symbol_name ?? qn.slice(qn.lastIndexOf('#') + 1)).toLowerCase();
}

function likeAll(column: string, terms: string[]): { sql: string; params: string[] } {
    return {
        sql: terms.map(() => `${column} LIKE ? ESCAPE '\\'`).join(' AND '),
        params: terms.map(t => `%${escapeLike(t)}%`),
    };
}

const IN_TESTS = /\/(tests?|fixtures?|examples?)\//i;
const mentionsTests = (terms: string[]) => terms.some(t => t.startsWith('test') || t.startsWith('fixture') || t.startsWith('example'));

/** One search: the candidates found so far and the tiers that add to them. */
/**
 * After the first section of a document, sections and code take turns. A section holds 1,300 letters where a
 * docstring holds 60, so almost any word is in one, and a row of them hid the code. Counting a word less in a
 * long text was tried: it finds the code a little better and the documentation far worse.
 */
function codeAmongSections(rows: NodeRow[]): NodeRow[] {
    const isSection = (row?: NodeRow) => row?.symbol_type === 'section';
    const code = rows.filter(row => !isSection(row));
    const waiting = [...rows], out: NodeRow[] = [], placed = new Set<NodeRow>();
    let next = 0;
    while (waiting.length > 0) {
        while (next < code.length && placed.has(code[next])) next++;
        const row = isSection(out[out.length - 1]) && isSection(waiting[0]) && next < code.length ? code[next] : waiting.shift()!;
        if (placed.has(row)) continue;
        placed.add(row);
        out.push(row);
    }
    return out;
}

class SymbolSearch {
    private readonly found = new Map<number, { row: NodeRow; order: number; fromDoc: boolean }>();
    private readonly editDistance = new Map<number, number>();
    /** Rows that have only some of the words. */
    private readonly partial = new Set<number>();
    /** What each stem of the query is worth: the rarer in the index, the more. Set when rows with some of the words are asked for. */
    private weights: Map<string, number> | undefined;
    private readonly where: string;
    private readonly params: unknown[];
    private readonly fetchCap: number;

    constructor(
        private readonly db: Database,
        private readonly parsed: ParsedQuery,
        private readonly limit: number,
        filters?: SymbolSearchFilters,
    ) {
        const clauses: string[] = [];
        this.params = [];
        if (filters?.symbol_type) { clauses.push('n.symbol_type = ?'); this.params.push(filters.symbol_type); }
        if (filters?.language) { clauses.push('n.language = ?'); this.params.push(filters.language); }
        if (filters?.visibility) { clauses.push('n.visibility = ?'); this.params.push(filters.visibility); }
        this.where = clauses.length > 0 ? `AND ${clauses.join(' AND ')}` : '';
        this.fetchCap = Math.max(limit * 10, 100);
    }

    get size(): number { return this.found.size; }

    private rows(sql: string, ...params: unknown[]): NodeRow[] {
        return this.db.prepare(sql).all(...params) as NodeRow[];
    }

    private add(rows: NodeRow[], fromDoc = false): void {
        for (const row of rows) {
            const id = row.id as number;
            if (!this.found.has(id)) this.found.set(id, { row, order: this.found.size, fromDoc });
        }
    }

    private hasNameHit(terms: string[]): boolean {
        const { joined } = this.parsed;
        for (const { row } of this.found.values()) {
            const name = nameOf(row);
            if ((joined && name.includes(joined)) || terms.every(t => name.includes(t))) return true;
        }
        return false;
    }

    /** The query is a whole symbol name. */
    private addExact(): void {
        if (!this.parsed.joined) return;
        this.add(this.rows(`SELECT n.* FROM nodes n WHERE n.symbol_name = ? COLLATE NOCASE ${this.where} LIMIT 50`, this.parsed.joined, ...this.params));
    }

    /**
     * Every word is a prefix, so "calc check" finds the checksum file's symbols;
     * the joined form finds a whole identifier whose camelCase parts were lost
     * when it was lowercased. Quoting keeps AND, OR and NOT plain words.
     */
    private addFts(terms: string[], mode: 'and' | 'or'): void {
        const { joined } = this.parsed;
        const group = terms.map(t => `"${t}"*`).join(mode === 'and' ? ' ' : ' OR ');
        const ftsQuery = mode === 'and' && /^[\p{L}\p{N}]+$/u.test(joined) && joined.length > 1
            ? `(${group}) OR "${joined}"*` : group;
        this.add(this.rows(
            `SELECT n.* FROM fts_symbols f JOIN nodes n ON f.rowid = n.id WHERE fts_symbols MATCH ? ${this.where} ORDER BY rank LIMIT ?`,
            ftsQuery, ...this.params, this.fetchCap));
    }

    /** The words are inside identifiers ("calculate" and "checksum" in calculatechecksum). */
    private addSubstring(terms: string[]): void {
        const l = likeAll('n.qualified_name', terms);
        this.add(this.rows(`SELECT n.* FROM nodes n WHERE ${l.sql} ${this.where} ORDER BY length(n.qualified_name) LIMIT 300`, ...l.params, ...this.params));
    }

    /**
     * The word is the end or middle of longer names: "manager" is also in
     * LockManager, which an exact `manager` must not hide. Reads only the
     * symbol_name index; short words are in too many names to say anything.
     */
    private addNamesContaining(term: string): void {
        if (term.length < 4) return;
        const ids = this.rows(
            `SELECT id FROM nodes INDEXED BY idx_nodes_symbol_name WHERE symbol_name LIKE ? ESCAPE '\\' LIMIT 300`,
            `%${escapeLike(term)}%`).map(r => r.id as number).filter(id => !this.found.has(id));
        if (ids.length === 0) return;
        this.add(this.rows(`SELECT n.* FROM nodes n WHERE n.id IN (${ids.map(() => '?').join(',')}) ${this.where}`, ...ids, ...this.params));
    }

    private addDocstring(terms: string[]): void {
        const d = likeAll('n.docstring', terms);
        this.add(this.rows(`SELECT n.* FROM nodes n WHERE n.docstring IS NOT NULL AND ${d.sql} ${this.where} LIMIT 50`, ...d.params, ...this.params), true);
    }

    /** All words together, then the tiers that need no name hit first. */
    gather(terms: string[]): void {
        this.addExact();
        this.addFts(terms, 'and');
        if (this.hasNameHit(terms)) {
            if (terms.length === 1) this.addNamesContaining(terms[0]);
            return;
        }
        this.addSubstring(terms);
        // One word asks for a name; a Korean one is seldom in a name, but in what describes it.
        if ((terms.length >= 2 || /[가-힣]/.test(terms[0])) && !this.hasNameHit(terms)) this.addDocstring(terms);
    }

    /**
     * Symbols with some of the words, in the middle of a name too (names are stored in lowercase, so
     * the full-text index has `rekeylegacyannotations` as one word) and in signature and docstring.
     * Reads the narrow columns of every symbol once; a huge index is asked by prefix instead.
     */
    gatherAny(terms: string[]): void {
        const stems = [...new Set(terms.map(stemOf))];
        const { n } = this.db.prepare('SELECT COUNT(*) AS n FROM nodes').get() as { n: number };
        if (n > MAX_WORD_SCAN) {
            const count = this.db.prepare('SELECT COUNT(*) AS n FROM fts_symbols WHERE fts_symbols MATCH ?');
            this.weights = new Map(stems.map(stem => [stem, rarity((count.get(`"${stem}"*`) as { n: number }).n, n)]));
            this.addFts(stems, 'or');
            return;
        }
        const seen: Array<{ id: number; inName: number; inText: number }> = [];
        const having = stems.map(() => 0);
        for (const [id, name, text] of this.db.prepare(`
            SELECT n.id, lower(coalesce(n.symbol_name, n.qualified_name)), lower(coalesce(n.docstring, '') || ' ' || coalesce(n.signature, '')) FROM nodes n
            WHERE 1 ${this.where}`).raw().iterate(...this.params) as Iterable<[number, string, string]>) {
            let inName = 0, inText = 0;
            for (let i = 0; i < stems.length; i++) {
                if (name.includes(stems[i])) inName |= 1 << i;
                else if (text.includes(stems[i])) inText |= 1 << i;
                else continue;
                having[i]++;
            }
            if (inName | inText) seen.push({ id, inName, inText });
        }
        const weights = having.map(count => rarity(count, n));
        this.weights = new Map(stems.map((stem, i) => [stem, weights[i]]));
        const worth = (s: { inName: number; inText: number }) => weights.reduce((sum, w, i) => sum + (s.inName >> i & 1 ? 2 * w : s.inText >> i & 1 ? w : 0), 0);
        const best = seen.map(s => ({ id: s.id, s: worth(s) })).sort((a, b) => b.s - a.s).slice(0, this.fetchCap);
        if (best.length === 0) return;
        const byId = new Map(this.rows(`SELECT n.* FROM nodes n WHERE n.id IN (${best.map(() => '?').join(',')})`, ...best.map(b => b.id)).map(row => [row.id as number, row]));
        this.add(best.map(b => byId.get(b.id)!));
    }

    /** A symbol of the program itself, not a file or a test (unless the query asks for tests). */
    private isProgram(row: NodeRow, terms: string[]): boolean {
        return row.symbol_type !== 'file' && (mentionsTests(terms) || !IN_TESTS.test(String(row.qualified_name)));
    }

    /** `hub.send`, `Client.run`: the query is the symbol's name after its file or type. */
    private isNamedWithin(row: NodeRow, terms: string[]): boolean {
        const { joined } = this.parsed;
        const dot = joined.lastIndexOf('.'), name = nameOf(row), qn = String(row.qualified_name).toLowerCase();
        return dot > 0 && joined.slice(dot + 1) === name.slice(name.lastIndexOf('.') + 1) && terms.every(t => qn.includes(t));
    }

    /** Whether the name of a symbol of the program has the query, whole or word by word. */
    answered(terms: string[]): boolean {
        const { joined } = this.parsed;
        return [...this.found.values()].some(({ row }) => {
            const name = nameOf(row);
            return this.isProgram(row, terms) && ((joined !== '' && name.includes(joined)) || terms.every(t => name.includes(t)) || this.isNamedWithin(row, terms));
        });
    }

    /**
     * "send message to agent" has all its words in one test only; the function is `send`.
     * Symbols with some of the words follow those of the program with all of them.
     */
    addPartial(terms: string[]): void {
        this.addDocstring(terms); // passed over when the name of a test had the words
        const before = new Set(this.found.keys());
        const names = terms.filter(t => t.length > 2);
        if (names.length > 0) {
            this.add(this.rows(`SELECT n.* FROM nodes n WHERE n.symbol_name COLLATE NOCASE IN (${names.map(() => '?').join(',')}) ${this.where} LIMIT 50`, ...names, ...this.params));
        }
        this.gatherAny(terms);
        for (const id of this.found.keys()) if (!before.has(id)) this.partial.add(id);
    }

    /** The query text itself, for a query with no letter or digit ("%", "==", "$"). */
    gatherLiteral(text: string): void {
        this.add(this.rows(
            `SELECT n.* FROM nodes n WHERE n.qualified_name LIKE ? ESCAPE '\\' ${this.where} ORDER BY length(n.qualified_name) LIMIT ?`,
            `%${escapeLike(text)}%`, ...this.params, this.limit));
    }

    /**
     * A typo: nothing contains the words, so look for the nearest name. This reads
     * only symbol_name and the row id, which idx_nodes_symbol_name covers, so it
     * never touches the wide node rows; user filters apply when the few near rows
     * are fetched.
     */
    gatherNearest(): void {
        const { joined } = this.parsed;
        // One or two mistyped words, not a sentence: a long phrase is never a typo of one name.
        if (!/^[a-z0-9_.]{5,40}$/.test(joined)) return;
        const maxEdits = joined.length >= 8 ? 2 : 1;
        const lo = joined.length - maxEdits;
        const hi = joined.length + maxEdits;
        // With at most `maxEdits` edits, one of maxEdits + 1 chunks of the query is intact in the name.
        const size = Math.ceil(joined.length / (maxEdits + 1));
        const chunks: string[] = [];
        for (let i = 0; i < joined.length; i += size) chunks.push(joined.slice(i, i + size));
        const near: Array<{ id: number; d: number }> = [];
        // A member (Type.member) can match by its last segment, so members always pass the SQL length test.
        const names = this.db.prepare(
            `SELECT id, symbol_name FROM nodes
             WHERE symbol_name IS NOT NULL AND (length(symbol_name) BETWEEN ${lo} AND ${hi} OR instr(symbol_name, '.') > 0)
             LIMIT ${MAX_NEAREST_SCAN}`).raw();
        for (const [id, raw] of names.all() as Array<[number, string]>) {
            const dot = raw.lastIndexOf('.');
            const wholeOk = Math.abs(raw.length - joined.length) <= maxEdits;
            const lastOk = dot >= 0 && Math.abs(raw.length - dot - 1 - joined.length) <= maxEdits;
            if (!wholeOk && !lastOk) continue;
            const name = raw.toLowerCase();
            if (!chunks.some(c => name.includes(c))) continue;
            const d = Math.min(
                wholeOk ? boundedEditDistance(joined, name, maxEdits) : maxEdits + 1,
                lastOk ? boundedEditDistance(joined, name.slice(dot + 1), maxEdits) : maxEdits + 1);
            if (d <= maxEdits) near.push({ id, d });
        }
        near.sort((a, b) => a.d - b.d);
        const top = near.slice(0, MAX_NEAREST);
        if (top.length === 0) return;
        this.add(this.rows(
            `SELECT n.* FROM nodes n WHERE n.id IN (${top.map(() => '?').join(',')}) AND n.symbol_type != 'file' ${this.where}`,
            ...top.map(t => t.id), ...this.params));
        for (const t of top) this.editDistance.set(t.id, t.d);
    }

    private score(row: NodeRow, order: number, fromDoc: boolean, terms: string[], testsAsked: boolean): number {
        const { joined, pathKey } = this.parsed;
        const qn = String(row.qualified_name).toLowerCase();
        const name = nameOf(row);
        const last = name.slice(name.lastIndexOf('.') + 1);
        let s = 0;
        if (joined) {
            if (name === joined) s += 100;
            else if (last === joined) s += 90;
            else if (name.startsWith(joined) || last.startsWith(joined)) s += 60;
            else if (this.isNamedWithin(row, terms)) s += 60;
            else if (name.includes(joined)) s += 45;
        }
        if ((pathKey.includes('/') || pathKey.includes('#')) && qn.endsWith(pathKey)) s += 120;
        if (this.weights && (this.partial.size === 0 || this.partial.has(row.id as number))) return this.weightedScore(row, order, qn, name, last, testsAsked);
        let nameHits = 0;
        let pathHits = 0;
        for (const t of terms) {
            if (name.includes(t)) nameHits++;
            else if (qn.includes(t)) pathHits++;
        }
        s += nameHits * 12 + pathHits * 3;
        if (nameHits + pathHits === terms.length) s += 15;
        if (nameHits === terms.length) s += 15;
        const type = String(row.symbol_type);
        if (type === 'class' || type === 'interface' || type === 'function' || type === 'method') s += 6;
        else if (type !== 'file') s -= 4;
        if (!testsAsked && IN_TESTS.test(qn)) s -= 12;
        if (fromDoc) s += 10;
        const d = this.editDistance.get(row.id as number);
        if (d !== undefined) s += 80 - 20 * d;
        s += Math.log1p(Number(row.fan_in) || 0) * 1.5;
        return s - (name.length * 0.05 + order * 0.02);
    }

    /** For a symbol with some of the words: which words, and where. */
    private weightedScore(row: NodeRow, order: number, qn: string, name: string, last: string, testsAsked: boolean): number {
        const text = `${row.docstring ?? ''} ${row.signature ?? ''}`.toLowerCase();
        let s = 0;
        for (const [stem, weight] of this.weights!) {
            if (last === stem) s += weight * 3;
            else if (name.includes(stem)) s += weight * 2;
            else if (text.includes(stem)) s += weight;
            else if (qn.includes(stem)) s += weight * 0.7;
        }
        const type = String(row.symbol_type);
        if (type !== 'class' && type !== 'interface' && type !== 'function' && type !== 'method') s *= 0.7;
        if (!testsAsked && IN_TESTS.test(qn)) s *= 0.7;
        return s + Math.log1p(Number(row.fan_in) || 0) * 0.3 - order * 0.005;
    }

    ranked(terms: string[]): NodeRow[] {
        const testsAsked = mentionsTests(terms);
        const rows = [...this.found.values()]
            .map(({ row, order, fromDoc }) => ({
                row, s: this.score(row, order, fromDoc, terms, testsAsked),
                first: this.partial.size > 0 && !this.partial.has(row.id as number) && this.isProgram(row, terms),
            }))
            .sort((a, b) => Number(b.first) - Number(a.first) || b.s - a.s)
            .map(x => x.row);
        return codeAmongSections(rows).slice(0, this.limit);
    }

    /** Rows in the order they were found (a literal search is already ordered). */
    unranked(): NodeRow[] {
        return [...this.found.values()].map(x => x.row).slice(0, this.limit);
    }
}

/** Search the symbol index; the best match first. Throws only if the database does. */
export function searchSymbolRows(db: Database, query: string, limit: number, filters?: SymbolSearchFilters): NodeRow[] {
    const parsed = parseSearchQuery(query);
    const search = new SymbolSearch(db, parsed, limit, filters);
    if (parsed.terms.length === 0) {
        const text = query.trim();
        if (!text) return [];
        search.gatherLiteral(text);
        return search.unranked();
    }
    let terms = parsed.terms;
    search.gather(terms);
    if (search.size === 0) {
        const ascii = terms.filter(t => /^[\x00-\x7f]+$/.test(t));
        if (ascii.length > 0 && ascii.length < terms.length) {
            terms = ascii; // a Korean word beside an identifier: the identifier is the search
            search.gather(terms);
        }
    }
    if (search.size === 0) search.gatherNearest();
    if (search.size === 0 && terms.length > 1) search.gatherAny(terms);
    else if (terms.length > 1 && !/[/#]/.test(parsed.pathKey) && !search.answered(terms)) search.addPartial(terms);
    return search.ranked(terms);
}
