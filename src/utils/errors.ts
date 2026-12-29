// The errno code of a failed system call (ENOENT, EACCES...), or null for any other error.
export function errnoCode(err: unknown): string | null {
  return err instanceof Error && "code" in err && typeof err.code === "string"
    ? err.code
    : null;
}
