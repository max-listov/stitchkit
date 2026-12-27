/**
 * The variables that point an acceptance run at a database of its own. None: a project
 * without a database needs none, and a file has its place in `databaseFiles`.
 */
export function acceptanceDatabase(
  _deployment: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  return {};
}
