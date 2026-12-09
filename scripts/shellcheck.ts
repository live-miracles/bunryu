/**
 * Lint the shell scripts with ShellCheck. CI installs a pinned release (see the Lint job in
 * .github/workflows/ci.yml) and fails without it; on a machine without `shellcheck` this
 * prints a note and passes, so `npm run lint` and the pre-commit hook still work.
 *
 *   node scripts/shellcheck.ts [file...]
 *
 * Without files it takes every tracked *.sh and the git hooks in .husky/.
 */
import { execFileSync, spawnSync } from "node:child_process";

const given = process.argv.slice(2);
const files =
  given.length > 0
    ? given
    : execFileSync("git", ["ls-files", "-z", "*.sh", ".husky/*"], {
        encoding: "utf8",
      })
        .split("\0")
        .filter(Boolean);

const result = spawnSync("shellcheck", files, { stdio: "inherit" });
if (result.error) {
  if (
    "code" in result.error &&
    result.error.code === "ENOENT" &&
    !process.env.CI
  ) {
    console.warn(
      "shellcheck is not installed: shell scripts not linted (CI lints them)",
    );
    process.exit(0);
  }
  console.error(`shellcheck: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
