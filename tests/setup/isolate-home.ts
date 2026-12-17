/**
 * Points ~ at a throwaway directory before a test file loads. Cynapx keeps its
 * indexes, locks and registry in ~/.cynapx, so without this the suite wrote to
 * the developer's real ones. HOME covers POSIX, USERPROFILE covers Windows.
 * A test that stubs them itself gets these values back from unstubAllEnvs().
 */
import * as fs from 'fs';
import * as path from 'path';

const root = process.env.CYNAPX_TEST_HOME_ROOT;
if (!root) throw new Error('CYNAPX_TEST_HOME_ROOT is not set: tests/setup/global-home.ts did not run.');

const home = fs.mkdtempSync(path.join(root, 'home-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
