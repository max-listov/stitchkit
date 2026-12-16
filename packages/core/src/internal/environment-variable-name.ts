/**
 * The name of an environment variable as POSIX shells, systemd units, launchd
 * plists and environment files all accept it: a letter or `_`, then letters,
 * digits and `_`. The env module and both service hosts check names with it.
 */
export const ENVIRONMENT_VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
