/**
 * Creates one throwaway directory for the whole run and removes it afterwards.
 * tests/setup/isolate-home.ts gives every test file its own HOME inside it.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removeFolder } from '../../src/utils/remove-folder';

export default function setup(): () => void {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cynapx-test-home-'));
    process.env.CYNAPX_TEST_HOME_ROOT = root;
    return () => {
        try {
            removeFolder(root);
        } catch (err) {
            // A leftover temp directory must not fail the run.
            console.warn(`Could not remove ${root}: ${err instanceof Error ? err.message : err}`);
        }
    };
}
