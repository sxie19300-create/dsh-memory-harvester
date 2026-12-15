/**
 * Unified test entry: `node test/run-all.mjs` (also `npm test` from the root).
 *
 * Node 24.20 no longer expands `node --test test/` as a directory
 * (ERR_UNSUPPORTED_DIR_IMPORT), so this module imports every *.test.mjs in one
 * runner process. Failures still propagate to the process exit code.
 *
 * Equivalent single-file forms (also supported):
 *   node --test test/remote.test.mjs
 *   node --test test/fold.test.mjs test/store.test.mjs
 */
import './fold.test.mjs'
import './store.test.mjs'
import './scanner.test.mjs'
import './idle.test.mjs'
import './writer.test.mjs'
import './rules.test.mjs'
import './harvest.test.mjs'
// Stage 2C
import './redact.test.mjs'
import './budget.test.mjs'
import './remote.test.mjs'
// Stage 3
import '../migration/test/convert.test.mjs'
