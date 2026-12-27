// The server's bounds on the name of a group, pipeline or output (parseName in
// src/utils/inputLimits.ts), for what the dashboard checks before sending.
export const MAX_NAME_LENGTH = 80;

// What is wrong with a trimmed name, as the end of a sentence, or null.
export function nameProblem(name: string): string | null {
  if (name.length > MAX_NAME_LENGTH)
    return `must be at most ${MAX_NAME_LENGTH} characters`;
  // oxlint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) return "contains control characters";
  return null;
}
