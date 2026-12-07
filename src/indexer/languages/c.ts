/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import { LanguageDescriptor } from './descriptor';
import { blankExportMacros, cVisibilityOf, pushIncludeEdge } from './c-include';

export const cDescriptor: LanguageDescriptor = {
    name: 'c',
    extensions: ['c', 'h'],
    grammarModule: 'tree-sitter-c',
    queryFile: 'c.scm',
    captureMap: [
        ['class', 'class'],
        ['function', 'function']
    ],
    defaultSymbolType: 'field',
    decisionPoints: ['if_statement', 'for_statement', 'while_statement', 'case_statement'],
    preprocessSource: blankExportMacros,
    visibilityOf: cVisibilityOf,
    resolveImport(node, fromQName, edges, _captureName, absFilePath) {
        pushIncludeEdge(node, fromQName, edges, absFilePath);
    }
};
