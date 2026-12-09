import { exitIfConfigUnusable } from "./configCheck.ts";
import { installLogTimestamps } from "./logTimestamps.ts";

// The first import of index.ts, so this runs before any module that reads a config
// file at load. A side-effect import rather than calls in index.ts: imports
// are evaluated before the importing module's own statements, in the order written. The timestamps come first so
// the exit message carries one like every other line.
installLogTimestamps();
exitIfConfigUnusable();
