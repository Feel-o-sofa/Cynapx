import { describe, it, expect } from 'vitest';
import { parseStartArgs } from '../src/cli/start-args';
import { listTools } from '../src/server/tool-dispatcher';

const parse = (...argv: string[]) => parseStartArgs(argv, listTools(), '9.9.9', { exit: false });

describe('server command line', () => {
    it('has the documented defaults', () => {
        expect(parse()).toEqual({
            options: {
                path: [process.cwd()], apiPort: '3000', index: true, watch: true,
                interactive: false, api: false, https: false, force: false, bind: '127.0.0.1',
            },
            tool: undefined,
        });
    });

    it('takes several projects after one --path, or one each', () => {
        expect(parse('--path', 'a', 'b', '--no-watch')).toMatchObject({ options: { path: ['a', 'b'], watch: false }, tool: undefined });
        expect(parse('--path', 'a', '--path', 'b').options.path).toEqual(['a', 'b']);
    });

    it('finds the tool after any number of paths', () => {
        const { options, tool } = parse('--no-index', '--path', 'a', 'b', 'search_symbols', '--query', 'main', '--limit', '5', '--semantic');
        expect(options).toMatchObject({ path: ['a', 'b'], index: false });
        expect(tool).toEqual({ name: 'search_symbols', args: { query: 'main', limit: 5, semantic: true } });
    });

    it('reads values by the type in the schema', () => {
        expect(parse('search_symbols', '--query=42', '--semantic', 'false').tool!.args).toEqual({ query: '42', semantic: false });
        expect(parse('search_symbols', '--query', '--x', '--query-embedding', '[1,2]').tool!.args).toEqual({ query: '--x', query_embedding: [1, 2] });
    });

    it('gives --path after a tool to the tool if it has one, else to the server', () => {
        expect(parse('get_setup_context', '--path', 'a')).toMatchObject({ options: { path: ['a'] }, tool: { args: {} } });
        expect(parse('initialize_project', '--mode', 'custom', '--path', 'b')).toMatchObject({
            options: { path: [process.cwd()] }, tool: { args: { mode: 'custom', path: 'b' } },
        });
    });

    it('keeps --force of the server and of check_consistency apart', () => {
        const { options, tool } = parse('check_consistency', '--repair', '--force');
        expect(options.force).toBe(false);
        expect(tool!.args).toEqual({ repair: true, force: true });
        expect(parse('--force', 'check_consistency')).toMatchObject({ options: { force: true }, tool: { args: {} } });
    });

    it('takes a project folder that is named like a tool', () => {
        expect(parse('--path', 'get_callers')).toMatchObject({ options: { path: ['get_callers'] }, tool: undefined });
    });

    it.each([
        [['get_setup_contxt'], /too many arguments/],
        [['--nope'], /unknown option/],
        [['search_symbols', 'main'], /unexpected "main"/],
        [['search_symbols', '--query'], /--query needs a value/],
        [['search_symbols', '--limit', 'x'], /--limit takes a number/],
        [['search_symbols', '--limit', 'Infinity'], /--limit takes a number/],
        [['search_symbols', '--no-index'], /has no argument --no-index .*before the tool name/],
        [['--api', 'get_setup_context'], /cannot be combined/],
    ])('rejects %j', (argv, message) => {
        expect(() => parse(...argv)).toThrow(message);
    });
});
