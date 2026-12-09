// Run by the pre-commit hook (.husky/pre-commit) on staged files only.
// Each file matches one glob, so two tools never touch the same file at once:
// lint-staged runs different globs concurrently. The Biome flags skip files it
// does not handle or ignores on purpose (biome.json) instead of failing the hook;
// Only safe fixes are applied (biome.json marks the Tailwind class order safe).
const biome =
  "biome check --write --no-errors-on-unmatched --files-ignore-unknown=true";

const config = {
  "*.{ts,js,mjs,cjs}": [
    biome,
    "oxlint --type-aware --report-unused-disable-directives-severity=error",
  ],
  "*.sh": ["node scripts/format-sh.ts --write", "node scripts/shellcheck.ts"],
  "!(*.{ts,js,mjs,cjs,sh})": biome,
};

export default config;
