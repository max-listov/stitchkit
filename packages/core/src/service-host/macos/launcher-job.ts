/**
 * What a launcher takes from the launchd job that starts it. Any program of the person can write such
 * a job, so the launcher has the commands of its program written into it and signed, and decides on
 * the variables and the directory itself.
 */
import { open } from 'node:fs/promises';
import { z } from 'zod';
import { ENVIRONMENT_VARIABLE_NAME } from '../../internal/environment-variable-name';
import { HARMLESS_VARIABLES, LAUNCHER_EXIT_FOREIGN_PROGRAM } from './launcher-source';

const MAX_COMMANDS = 32;
const MAX_WORDS = 64;
const MAX_VARIABLES = 64;
const MAX_WORD_BYTES = 4_096;
/** How the private arguments begin with which a program starts itself for the package. */
const PRIVATE_ARGUMENT = '--stitchkit-';
const ANY_WORD = /^[A-Za-z0-9][A-Za-z0-9._,:=@+-]*$/;

/** The variables of a job that tell a program about the person and the session, and run nothing. */
const KNOWN_VARIABLES = [
  ...['HOME', 'LANG', 'TZ', 'SSH_AUTH_SOCK'],
  ...['XPC_SERVICE_NAME', 'XPC_FLAGS', '__CF_USER_TEXT_ENCODING'],
  ...['STITCHKIT_SERVICE_PROGRAMS', 'STITCHKIT_SERVICE_INSTALLATION'],
  ...HARMLESS_VARIABLES,
];
const KNOWN_PREFIX = 'LC_';
/** The launcher asks the system for these: they say where a program finds commands and its files. */
const OWN_VARIABLES = ['PATH', 'SHELL', 'HOME', 'TMPDIR', 'USER', 'LOGNAME'];
/** The home of an account nobody logs in with. Only root can write a job for one. */
export const NO_HOME = '/var/empty';
const SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';

const WordSchema = z
  .string()
  .refine(
    (word) => !word.includes('\0') && Buffer.byteLength(word) <= MAX_WORD_BYTES,
    'a word of a command has no NUL byte and at most 4096 bytes',
  )
  .refine(
    (word) => !word.startsWith(PRIVATE_ARGUMENT),
    `${PRIVATE_ARGUMENT}* is how a program starts itself, and never comes from launchd`,
  );

/** The part of a command, or a directory, that differs from one Mac to another. */
const AnyPathSchema = z.strictObject({ any: z.literal('path') });

/** One file of the account, wherever its home is: `.config/home/settings.json`. */
const HomePathSchema = z.strictObject({
  home: WordSchema.refine(
    (path) =>
      path.split('/').every((part) => part !== '' && part !== '.' && part !== '..'),
    'a path in the home directory begins without a slash and holds no `.` or `..`',
  ),
});

const CommandSchema = z
  .array(
    z.union([
      WordSchema,
      HomePathSchema,
      z.strictObject({ any: z.enum(['path', 'word']) }),
    ]),
  )
  .max(MAX_WORDS)
  .readonly();

/**
 * The commands a launcher starts its program with, each as the arguments after the program. A word is
 * taken literally, and `{ home: '.config/home/settings.json' }` is that one file of the account.
 * `{ any: 'path' }` stands for any absolute path, and with it for whatever somebody wrote there;
 * `{ any: 'word' }` for one value of letters, digits and `._,:=@+-` that does not begin with a hyphen.
 * None of them can be an option.
 *
 * `any` takes whatever the job says: arguments, variables and directory. It is for a launcher whose
 * purpose is to run commands of others. Every program of the person can then run any code with what
 * macOS allows the app, so such an app must not be given anything.
 */
export const MacosLauncherCommandsSchema = z.union([
  z.literal('any'),
  z.array(CommandSchema).min(1).max(MAX_COMMANDS).readonly(),
]);

/** See {@link MacosLauncherCommandsSchema}. */
export type MacosLauncherCommands = z.infer<typeof MacosLauncherCommandsSchema>;

/** Names of variables the program gets from the job, besides the known ones. */
export const MacosLauncherVariablesSchema = z
  .array(
    z
      .string()
      .regex(ENVIRONMENT_VARIABLE_NAME)
      .refine(
        (name) => !OWN_VARIABLES.includes(name),
        `${OWN_VARIABLES.join(', ')} never come from launchd: write them into the launcher`,
      ),
  )
  .max(MAX_VARIABLES)
  .readonly();

/** Where the program starts: a directory, or the one of the job. */
export const MacosLauncherDirectorySchema = z.union([z.string().min(1), AnyPathSchema]);

const MANIFEST_MARK = 'stitchkit-launcher-v1:';
/** A launcher has some hundred kilobytes; a larger file is a program. */
const MAX_LAUNCHER_BYTES = 4 * 1024 * 1024;

const ManifestSchema = z.strictObject({
  /** Missing in a launcher that ignores the arguments of the job. */
  commands: MacosLauncherCommandsSchema.optional(),
  /** What the program is signed as; missing in a launcher with its program written into it. */
  programs: z.array(z.string()).readonly().optional(),
  variables: z.array(z.string()).readonly(),
  directory: z.enum(['own', 'job']),
});
/** What a built launcher says about itself, for whoever writes a job for it. */
export type LauncherManifest = z.infer<typeof ManifestSchema>;

/** The text a launcher carries. It decides nothing; the code of the launcher does. */
export const launcherManifestText = (manifest: LauncherManifest) =>
  `${MANIFEST_MARK}${JSON.stringify(ManifestSchema.parse(manifest))}`;

/** What the launcher at `path` says about itself; `undefined` for a file that is no such launcher. */
export async function readLauncherManifest(
  path: string,
): Promise<LauncherManifest | undefined> {
  const file = await open(path, 'r');
  try {
    if ((await file.stat()).size > MAX_LAUNCHER_BYTES) return undefined;
    const bytes = await file.readFile();
    for (
      let at = bytes.indexOf(MANIFEST_MARK);
      at >= 0;
      at = bytes.indexOf(MANIFEST_MARK, at + 1)
    ) {
      const start = at + MANIFEST_MARK.length;
      const text = bytes.toString('utf8', start, bytes.indexOf(0, start));
      try {
        const parsed = ManifestSchema.safeParse(JSON.parse(text));
        if (parsed.success) return parsed.data;
      } catch {
        // The mark alone, as in a program that contains this module.
      }
    }
    return undefined;
  } finally {
    await file.close();
  }
}

type Command = Exclude<MacosLauncherCommands, 'any'>[number];

const isWord = (expected: Command[number], given: string, home: string) => {
  if (typeof expected === 'string') return given === expected;
  if ('home' in expected) return given === `${home}/${expected.home}`;
  return expected.any === 'path' ? given.startsWith('/') : ANY_WORD.test(given);
};
/** The same answer as the code in the launcher gives. */
const startsWith = (
  commands: MacosLauncherCommands,
  args: readonly string[],
  home: string,
) =>
  commands === 'any' ||
  commands.some(
    (command) =>
      command.length === args.length &&
      command.every((expected, index) => isWord(expected, args[index] ?? '', home)),
  );

const isPassedOn = (name: string, variables: readonly string[]) =>
  KNOWN_VARIABLES.includes(name) ||
  name.startsWith(KNOWN_PREFIX) ||
  variables.includes(name);

/** Why the launcher would not start this job as it is meant, or `undefined`. */
export function refusalOf(
  { commands, variables, directory }: LauncherManifest,
  job: {
    readonly args: readonly string[];
    readonly environment: readonly string[];
    readonly workingDirectory: string | undefined;
    readonly home: string;
  },
): string | undefined {
  if (commands === 'any') return undefined;
  if (commands && !startsWith(commands, job.args, job.home)) {
    const shown = commands.map((command) =>
      command
        .map((word) => {
          if (typeof word === 'string') return word;
          return 'home' in word ? `${job.home}/${word.home}` : `<any ${word.any}>`;
        })
        .join(' '),
    );
    return `the launcher of the app does not start the program with ${JSON.stringify(job.args.join(' '))}, only with ${shown.map((each) => JSON.stringify(each)).join(', ')}: name it in \`commands\` when the app is built`;
  }
  const own = job.environment.filter((name) => OWN_VARIABLES.includes(name));
  const lost = job.environment.filter((name) => !isPassedOn(name, variables));
  if (own.length > 0)
    return `the launcher of the app sets ${own.join(' and ')} itself: write it into \`environment\` when the app is built`;
  if (lost.length > 0)
    return `the launcher of the app does not pass on ${lost.join(', ')}: name it in \`variables\` when the app is built`;
  if (job.workingDirectory !== undefined && directory === 'own')
    return 'the launcher of the app chooses the directory itself: give it `workingDirectory` when the app is built';
  return undefined;
}

/** Leaves the program only variables that are known or named, and asks the system for the rest. */
export const keepVariablesSource = (variables: readonly string[]) => `/*
 * A job can name any variable, and many run code: a PATH with another program in it, options of a
 * runtime. Only what is known or was named at the build goes on.
 */
static int is_passed_on(const char *entry) {
  static const char *const names[] = { ${[...KNOWN_VARIABLES, ...variables].map((name) => JSON.stringify(name)).join(', ')} };
  if (strncmp(entry, "${KNOWN_PREFIX}", ${KNOWN_PREFIX.length}) == 0) return 1;
  for (size_t i = 0; i < sizeof(names) / sizeof(names[0]); i++) {
    size_t length = strlen(names[i]);
    if (strncmp(entry, names[i], length) == 0 && entry[length] == '=') return 1;
  }
  return 0;
}

static int choose_variables(void) {
  char **kept = environ;
  for (char **entry = environ; *entry != NULL; entry++) {
    if (is_passed_on(*entry)) *kept++ = *entry;
  }
  *kept = NULL;
  if (setenv("PATH", "${SYSTEM_PATH}", 1) != 0) return 0;
  struct passwd *person = getpwuid(getuid());
  if (person == NULL || person->pw_dir == NULL || person->pw_dir[0] != '/') {
    (void)fprintf(stderr, "launcher: the system does not say where the home of this account is\\n");
    return 0;
  }
  /* An account without a home gets it from its job, which only root can write. */
  if (strcmp(person->pw_dir, "${NO_HOME}") != 0 && setenv("HOME", person->pw_dir, 1) != 0) return 0;
  if (setenv("USER", person->pw_name, 1) != 0 || setenv("LOGNAME", person->pw_name, 1) != 0) return 0;
  if (person->pw_shell != NULL && setenv("SHELL", person->pw_shell, 1) != 0) return 0;
#ifdef __APPLE__
  /* Bun writes the addons of a program there and loads them. */
  char temporary[1024];
  size_t length = confstr(_CS_DARWIN_USER_TEMP_DIR, temporary, sizeof(temporary));
  if (length == 0 || length > sizeof(temporary) || setenv("TMPDIR", temporary, 1) != 0) return 0;
#endif
  return 1;
}
`;

/** Compares the arguments of the job with the commands of the launcher. */
export function commandsSource(
  commands: Exclude<MacosLauncherCommands, 'any'>,
  bytes: (value: string) => string,
): string {
  const words = commands.map((command, at) =>
    command.flatMap((word, index) => {
      if (typeof word !== 'string' && 'any' in word) return [];
      const text = typeof word === 'string' ? word : word.home;
      return [`static const char k_word_${at}_${index}[] = ${bytes(text)};`];
    }),
  );
  const rows = commands.map((command, at) => {
    const entries = command.map((word, index) => {
      if (typeof word === 'string') return `{ LITERAL, k_word_${at}_${index} }`;
      if ('home' in word) return `{ IN_HOME, k_word_${at}_${index} }`;
      return `{ ${word.any === 'path' ? 'ANY_PATH' : 'ANY_WORD'}, NULL }`;
    });
    return `static const struct word k_command_${at}[] = { ${[...entries, '{ END, NULL }'].join(', ')} };`;
  });
  return `/* The commands of the program. Every other one is refused before the program is started. */
enum kind { END, LITERAL, IN_HOME, ANY_PATH, ANY_WORD };
struct word { enum kind kind; const char *text; };
${[...words.flat(), ...rows].join('\n')}
static const struct word *const k_commands[] = { ${commands.map((_, at) => `k_command_${at}`).join(', ')} };

static int is_letter(char c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9');
}

static int is_in_home(const char *path, const char *given) {
  const char *home = getenv("HOME");
  size_t length = home == NULL ? 0 : strlen(home);
  if (length == 0 || strncmp(given, home, length) != 0 || given[length] != '/') return 0;
  return strcmp(given + length + 1, path) == 0;
}

static int is_word(const struct word *expected, const char *given) {
  if (expected->kind == LITERAL) return strcmp(expected->text, given) == 0;
  if (expected->kind == IN_HOME) return is_in_home(expected->text, given);
  if (expected->kind == ANY_PATH) return given[0] == '/';
  if (!is_letter(given[0])) return 0;
  for (const char *c = given; *c != '\\0'; c++) {
    if (!is_letter(*c) && strchr("._,:=@+-", *c) == NULL) return 0;
  }
  return 1;
}

static int is_command(char **given) {
  for (size_t i = 0; i < sizeof(k_commands) / sizeof(k_commands[0]); i++) {
    const struct word *expected = k_commands[i];
    char **word = given;
    while (expected->kind != END && *word != NULL && is_word(expected, *word)) {
      expected++;
      word++;
    }
    if (expected->kind == END && *word == NULL) return 1;
  }
  (void)fprintf(stderr, "launcher: refused the arguments: the app was not built to start its program with them\\n");
  return 0;
}
`;
}

/** Ends a launcher whose job has another command. `given` is C. */
export const checkCommandLine = (given: string) =>
  `  if (!is_command(${given})) return ${LAUNCHER_EXIT_FOREIGN_PROGRAM};`;
