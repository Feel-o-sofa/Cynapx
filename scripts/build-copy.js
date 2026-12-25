/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 *
 * build:copy — copies non-TS runtime assets into dist/ after tsc.
 *
 * P13-1 (v9 A-7 잔존): this replaces the former inline `node -e` script whose
 * blanket `try { ... } catch (e) {}` silently swallowed every copy failure.
 * Copy failures now fail the build.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

// tree-sitter query files — required at runtime by the language providers.
const queriesSrc = path.join(ROOT, 'src', 'indexer', 'languages', 'queries');
const queriesDst = path.join(ROOT, 'dist', 'indexer', 'languages', 'queries');
fs.cpSync(queriesSrc, queriesDst, { recursive: true });

console.error('[build:copy] queries copied');
