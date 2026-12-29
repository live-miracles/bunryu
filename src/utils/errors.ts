// The errno code of a failed system call (ENOENT, EACCES...), or null for any other error.
export function errnoCode(err: unknown): string | null {
  return err instanceof Error && "code" in err && typeof err.code === "string"
    ? err.code
    : null;
}

const SHORT_ERROR_CHARS = 200;

// The last line of a process's error, cut to a length the status and the pipeline log show.
export function shortError(message: string): string {
  const line = message.trim().split("\n").pop() ?? "";
  return line.length > SHORT_ERROR_CHARS
    ? `${line.slice(0, SHORT_ERROR_CHARS - 3)}...`
    : line;
}
