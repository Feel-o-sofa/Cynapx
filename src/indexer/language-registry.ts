/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import { LanguageProvider } from './types';
import { LanguageDescriptor, LANGUAGE_DESCRIPTORS, createLanguageProvider } from './languages';
import * as path from 'path';
import * as fs from 'fs';
import { Logger } from '../utils/logger';
import { fileStamp } from '../utils/file-stamp';


const log = new Logger('LanguageRegistry');
/**
 * C++ constructs that C does not have: a class or namespace body, templates,
 * access specifiers, `virtual`, scope resolution, C++ standard headers.
 */
const CPP_HEADER_MARKERS = /^\s*(?:class|namespace)\s+\w+[^;(]*\{|^\s*namespace\s*\{|\btemplate\s*<|^\s*(?:public|private|protected)\s*:|\bvirtual\s|\w::\w|#\s*include\s*<(?:iostream|string|string_view|vector|memory|map|unordered_map|set|unordered_set|algorithm|functional|utility|optional|variant|array|cstdint|cstdio|cstdlib|cstring)>/m;
const cppHeaderCache = new Map<string, { stamp: string | undefined; cpp: boolean }>();

/** True when a `.h` file is written in C++. An unreadable file is taken as C. */
export function isCppHeader(filePath: string): boolean {
    try {
        const stamp = fileStamp(filePath);
        const cached = cppHeaderCache.get(filePath);
        if (cached && stamp !== undefined && cached.stamp === stamp) return cached.cpp;
        const fd = fs.openSync(filePath, 'r');
        let text: string;
        try {
            const buffer = Buffer.alloc(Math.min(fs.fstatSync(fd).size, 64 * 1024));
            fs.readSync(fd, buffer, 0, buffer.length, 0);
            text = buffer.toString('utf8');
        } finally {
            fs.closeSync(fd);
        }
        // `::` inside comments and strings is not evidence; strip both first.
        const code = text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"/g, '');
        const cpp = CPP_HEADER_MARKERS.test(code) || /#\s*include\s*<(?:iostream|string|vector|memory|map)>/.test(text);
        cppHeaderCache.set(filePath, { stamp, cpp });
        return cpp;
    } catch {
        return false;
    }
}

/** S-1: opt-in switch for loading user plugins from ~/.cynapx/plugins. */
export const PLUGIN_ENV_VAR = 'CYNAPX_ENABLE_PLUGINS';
export class LanguageRegistry {
    private static instance: LanguageRegistry;
    private providers: Map<string, LanguageProvider> = new Map();
    private pluginDirs: string[] = [];

    /**
     * Extension → descriptor map for the built-in languages, derived from the
     * declarative LANGUAGE_DESCRIPTORS array (single source of truth).
     * Providers are still instantiated lazily on first lookup so that the
     * native grammar of a language is only loaded when actually needed.
     */
    private extensionMap: Map<string, LanguageDescriptor> = new Map();

    private constructor() {
        for (const descriptor of LANGUAGE_DESCRIPTORS) {
            for (const ext of descriptor.extensions) {
                this.extensionMap.set(ext.toLowerCase(), descriptor);
            }
        }

        // S-1: ~/.cynapx/plugins is scanned only when the user opts in with
        // CYNAPX_ENABLE_PLUGINS=1. Plugins are loaded with require() and run
        // in-process, so loading whatever sits in that folder must not be the
        // default.
        const userPluginDir = path.join(process.env.USERPROFILE || process.env.HOME || '', '.cynapx', 'plugins');
        if (fs.existsSync(userPluginDir)) {
            if (LanguageRegistry.pluginsEnabled()) {
                this.pluginDirs.push(userPluginDir);
            } else {
                log.warn(`LanguageRegistry: plugin directory ${userPluginDir} exists but plugin loading is disabled. Set ${PLUGIN_ENV_VAR}=1 to load plugins from it.`);
            }
        }
        this.scanPlugins();
    }

    private static pluginsEnabled(): boolean {
        return process.env[PLUGIN_ENV_VAR] === '1';
    }

    public static getInstance(): LanguageRegistry {
        if (!this.instance) {
            this.instance = new LanguageRegistry();
        }
        return this.instance;
    }

    private scanPlugins(): void {
        for (const dir of this.pluginDirs) {
            if (!fs.existsSync(dir)) continue;

            try {
                const files = fs.readdirSync(dir);
                for (const file of files) {
                    // S-1: only compiled `.js` — a `.ts` file cannot be require()d
                    // by the compiled runtime.
                    if (file.endsWith('.js')) {
                        const fullPath = path.join(dir, file);
                        this.tryRegisterPlugin(fullPath);
                    }
                }
            } catch (err) {
                log.error(`LanguageRegistry: Error scanning directory ${dir}: ${err}`);
            }
        }
    }

    private tryRegisterPlugin(fullPath: string): void {
        try {
            // Using require for plugin loading
            const plugin = require(fullPath);
            let registeredCount = 0;

            for (const key in plugin) {
                const Exported = plugin[key];
                if (typeof Exported === 'function') {
                    try {
                        const instance = new Exported();
                        if (this.isLanguageProvider(instance)) {
                            this.register(instance);
                            registeredCount++;
                        }
                    } catch {
                        // Not a constructible provider class, skip
                    }
                }
            }
            if (registeredCount > 0) {
                log.error(`LanguageRegistry: Registered ${registeredCount} provider(s) from ${fullPath}`);
            }
        } catch (err) {
            log.error(`LanguageRegistry: Failed to load plugin ${fullPath}: ${err}`);
        }
    }

    private isLanguageProvider(obj: any): obj is LanguageProvider {
        return obj &&
               Array.isArray(obj.extensions) &&
               typeof obj.languageName === 'string' &&
               typeof obj.getLanguage === 'function' &&
               typeof obj.getQuery === 'function';
    }

    public register(provider: LanguageProvider): void {
        provider.extensions.forEach(ext => {
            const normalizedExt = ext.toLowerCase();
            // External plugins or explicit registration takes precedence over lazy internal map
            this.providers.set(normalizedExt, provider);
        });
    }

    public getProvider(filePath: string): LanguageProvider | undefined {
        let ext = filePath.split('.').pop()?.toLowerCase();
        if (!ext) return undefined;
        // `.h` is shared by C and C++: a header written in C++ is parsed as C++.
        if (ext === 'h' && isCppHeader(filePath)) ext = 'hpp';

        if (this.providers.has(ext)) {
            return this.providers.get(ext);
        }

        // Lazily instantiate the built-in provider from its descriptor
        const descriptor = this.extensionMap.get(ext);
        if (descriptor) {
            try {
                const provider = createLanguageProvider(descriptor);
                // Force the grammar load now so a broken/missing native module
                // degrades gracefully (getProvider → undefined) instead of
                // throwing later during parsing.
                provider.getLanguage();
                this.register(provider);
                return provider;
            } catch (err) {
                log.error(`LanguageRegistry: Failed to lazy load provider for .${ext}: ${err}`);
            }
        }

        return undefined;
    }

    public getAllExtensions(): string[] {
        const extensions = Array.from(this.extensionMap.keys());
        // Also add extensions from dynamically loaded providers
        this.providers.forEach(p => {
            p.extensions.forEach(ext => {
                if (!extensions.includes(ext)) extensions.push(ext);
            });
        });
        return extensions;
    }
}
