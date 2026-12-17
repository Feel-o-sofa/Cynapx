/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 *
 * Command line of the server: `cynapx [server options] [tool [tool arguments]]`.
 *
 *   cynapx --path ./a ./b
 *   cynapx --path ./a search_symbols --query main --limit 5
 */
import { Command } from 'commander';

/** The part of a tool definition that the command line needs. */
export interface ToolShape {
    name: string;
    inputSchema: { properties?: Record<string, { type?: string } | undefined> };
}

export interface StartOptions {
    path: string[];
    apiPort: string;
    index: boolean;
    watch: boolean;
    interactive: boolean;
    api: boolean;
    https: boolean;
    force: boolean;
    bind: string;
}

export interface StartArgs {
    options: StartOptions;
    /** A tool to run once; the server exits after it. */
    tool?: { name: string; args: Record<string, unknown> };
}

/** Options whose next word is their value, so never a tool name. */
const TAKES_VALUE = new Set(['-p', '--path', '--api-port', '--bind']);

/**
 * Parses the arguments after `node bootstrap.js`. Prints usage and exits for
 * `--help`, `--version` and mistakes, as commander does, unless `exit` is false:
 * then it throws.
 */
export function parseStartArgs(argv: string[], tools: ToolShape[], version: string, { exit = true } = {}): StartArgs {
    const program = new Command();
    if (!exit) program.exitOverride().configureOutput({ writeErr: () => {}, writeOut: () => {} });
    program
        .name('cynapx')
        .description('High-performance isolated code knowledge engine for AI agents')
        .usage('[options] [tool [--argument value ...]]')
        .version(version)
        .option('-p, --path <paths...>', 'Project paths to analyze', [process.cwd()])
        .option('--api-port <number>', 'Port for the REST API server', '3000')
        .option('--no-index', 'Do not index the given projects at start')
        .option('--no-watch', 'Disable file watching')
        .option('--interactive', 'Start in interactive REPL mode', false)
        .option('--api', 'Start the REST API server', false)
        .option('--https', 'Enable ephemeral HTTPS for API server', false)
        .option('--force', 'Rebuild the index of the given projects from every file', false)
        .option('--bind <address>', 'Bind address for the REST API server', '127.0.0.1');

    // The tool name ends the server options. `--path` takes any number of
    // words, so commander alone would read the name as one more path.
    const at = argv.findIndex((word, i) => tools.some(t => t.name === word) && !TAKES_VALUE.has(argv[i - 1]));
    const serverArgs = at < 0 ? [...argv] : argv.slice(0, at);
    let tool: StartArgs['tool'];
    try {
        if (at >= 0) {
            const definition = tools.find(t => t.name === argv[at])!;
            const parsed = parseToolArgs(definition, argv.slice(at + 1));
            serverArgs.push(...parsed.serverArgs);
            tool = { name: definition.name, args: parsed.args };
        }
    } catch (err) {
        program.error(`error: ${err instanceof Error ? err.message : err}`);
    }

    program.parse(serverArgs, { from: 'user' });
    const options = program.opts<StartOptions>();
    if (tool && (options.api || options.interactive)) {
        program.error(`error: ${tool.name} cannot be combined with --api or --interactive`);
    }
    return { options, tool };
}

/**
 * `--name value`, `--name=value` and bare `--flag`, read by the types in the
 * tool's schema. A `--path` the tool has no argument for names the project, so
 * it may also follow the tool.
 */
function parseToolArgs(tool: ToolShape, words: string[]): { args: Record<string, unknown>; serverArgs: string[] } {
    const properties = tool.inputSchema.properties ?? {};
    const args: Record<string, unknown> = {};
    const serverArgs: string[] = [];
    for (let i = 0; i < words.length; i++) {
        const match = /^--([\w-]+)(?:=(.*))?$/s.exec(words[i] === '-p' ? '--path' : words[i]);
        if (!match) throw new Error(`unexpected "${words[i]}" after ${tool.name}; write tool arguments as --name value`);
        const name = match[1].replace(/-/g, '_');
        const type = properties[name]?.type;
        if (!properties[name] && name !== 'path') {
            const known = Object.keys(properties).map(p => `--${p}`).join(', ') || 'none';
            throw new Error(`${tool.name} has no argument --${match[1]} (arguments: ${known}). Server options go before the tool name`);
        }
        let value = match[2];
        if (type === 'boolean') {
            if (value === undefined && /^(?:true|false)$/.test(words[i + 1] ?? '')) value = words[++i];
            if (value !== undefined && !/^(?:true|false)$/.test(value)) throw new Error(`--${match[1]} takes true or false`);
            args[name] = value !== 'false';
            continue;
        }
        if (value === undefined) value = words[++i];
        if (value === undefined) throw new Error(`--${match[1]} needs a value`);
        if (properties[name]) args[name] = convert(match[1], value, type);
        else serverArgs.push('--path', value);
    }
    return { args, serverArgs };
}

function convert(name: string, value: string, type: string | undefined): unknown {
    if (type === 'number' || type === 'integer') {
        const n = Number(value);
        if (value.trim() === '' || !Number.isFinite(n)) throw new Error(`--${name} takes a number`);
        return n;
    }
    if (type === 'array' || type === 'object') {
        try {
            return JSON.parse(value);
        } catch {
            throw new Error(`--${name} takes JSON (${type})`);
        }
    }
    return value;
}
