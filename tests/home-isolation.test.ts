/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 *
 * The suite must never touch the developer's ~/.cynapx: tests register
 * projects, take locks and rebuild indexes there.
 */
import { describe, it, expect } from 'vitest';
import * as os from 'os';
import { getCentralStorageDir, getRegistryPath, isPathInside } from '../src/utils/paths';

describe('test HOME isolation', () => {
    it('keeps the central storage in the throwaway home', () => {
        const root = process.env.CYNAPX_TEST_HOME_ROOT;
        expect(root).toBeTruthy();
        expect(isPathInside(os.homedir(), root!)).toBe(true);
        expect(isPathInside(getCentralStorageDir(), root!)).toBe(true);
        expect(isPathInside(getRegistryPath(), root!)).toBe(true);
    });
});
