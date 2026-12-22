/** Single-quote a value for POSIX sh, so a generated script never interprets it. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}
