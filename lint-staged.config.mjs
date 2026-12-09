// Run by the pre-commit hook (.husky/pre-commit) on staged files only.
// Each file matches one glob, so Prettier and ESLint never touch the same file
// at once: lint-staged runs different globs concurrently. --ignore-unknown and
// --no-warn-ignored skip files a tool does not handle or ignores on purpose
// (.prettierignore, eslint.config.mjs) instead of failing the hook.
const format = 'prettier --write --ignore-unknown';

const config = {
    '*.{ts,js,mjs,cjs}': [format, 'eslint --no-warn-ignored'],
    '!(*.{ts,js,mjs,cjs})': format,
};

export default config;
