/** The parts of the C program that starts a service, which are the same for every service. */

/** Exit code of a launcher that was given a program it must not run (EX_NOPERM). */
export const LAUNCHER_EXIT_FOREIGN_PROGRAM = 77;

/** How the names begin that a launcher keeps from its program. */
const CODE_VARIABLES = ['BUN_', 'DYLD_', 'NODE_OPTIONS', 'NODE_PATH'];

/**
 * Whole names that begin like one of those and only set a number: how often an idle Bun looks for memory to free.
 */
export const HARMLESS_VARIABLES = ['BUN_GC_TIMER_INTERVAL'];

/** Whether a launcher drops this variable instead of passing it on. */
export const isDroppedByLauncher = (name: string) =>
  !HARMLESS_VARIABLES.includes(name) &&
  CODE_VARIABLES.some((prefix) => name.startsWith(prefix));

const cStrings = (names: readonly string[]) =>
  names.map((name) => JSON.stringify(name)).join(', ');

/** Takes away the variables that would run other code with the rights of the launcher. */
export const DROP_SOURCE = `/*
 * Variables that make a runtime or the loader run other code before the program, or instead of it.
 * BUN_BE_BUN=1 turns every program compiled by Bun into Bun itself, and NODE_PATH names a directory
 * for a package the program does not contain.
 */
static void drop_code_variables(void) {
  static const char *const prefixes[] = { ${cStrings(CODE_VARIABLES)} };
  static const char *const harmless[] = { ${cStrings(HARMLESS_VARIABLES.map((name) => `${name}=`))} };
  char **kept = environ;
  for (char **entry = environ; *entry != NULL; entry++) {
    int drop = 0;
    for (size_t i = 0; i < sizeof(prefixes) / sizeof(prefixes[0]); i++) {
      if (strncmp(*entry, prefixes[i], strlen(prefixes[i])) == 0) drop = 1;
    }
    for (size_t i = 0; i < sizeof(harmless) / sizeof(harmless[0]); i++) {
      if (strncmp(*entry, harmless[i], strlen(harmless[i])) == 0) drop = 0;
    }
    if (!drop) *kept++ = *entry;
  }
  *kept = NULL;
}
`;

/** Reads the signature of the program that is about to run; only for a launcher without a target. */
export const TRUST_SOURCE = `/* A requirement on the program: signed by one of these developers, and as one of these programs. */
static SecRequirementRef create_requirement(void) {
  SecCodeRef self = NULL;
  SecStaticCodeRef file = NULL;
  CFDictionaryRef info = NULL;
  CFMutableStringRef text = NULL;
  SecRequirementRef requirement = NULL;
  if (SecCodeCopySelf(kSecCSDefaultFlags, &self) != errSecSuccess) goto done;
  if (SecCodeCopyStaticCode(self, kSecCSDefaultFlags, &file) != errSecSuccess) goto done;
  if (SecCodeCopySigningInformation(file, kSecCSSigningInformation, &info) != errSecSuccess) goto done;
  CFTypeRef team = CFDictionaryGetValue(info, kSecCodeInfoTeamIdentifier);
  if (team == NULL || CFGetTypeID(team) != CFStringGetTypeID()) goto done;
  text = CFStringCreateMutable(NULL, 0);
  if (text == NULL) goto done;
  CFStringAppendFormat(
    text, NULL,
    CFSTR("anchor apple generic and (certificate leaf[subject.OU] = \\"%@\\""), (CFStringRef)team
  );
  for (size_t i = 0; k_other_teams[i] != NULL; i++) {
    CFStringAppendFormat(text, NULL, CFSTR(" or certificate leaf[subject.OU] = \\"%s\\""), k_other_teams[i]);
  }
  CFStringAppend(text, CFSTR(")"));
  /* Every other product of the same developer would have the rights of this one too. */
  for (size_t i = 0; k_programs[i] != NULL; i++) {
    CFStringAppendFormat(text, NULL, CFSTR(" %s identifier \\"%s\\""), i == 0 ? "and (" : "or", k_programs[i]);
  }
  CFStringAppend(text, CFSTR(")"));
  if (SecRequirementCreateWithString(text, kSecCSDefaultFlags, &requirement) != errSecSuccess) requirement = NULL;
done:
  if (text != NULL) CFRelease(text);
  if (info != NULL) CFRelease(info);
  if (file != NULL) CFRelease(file);
  if (self != NULL) CFRelease(self);
  return requirement;
}

/* Asks about the process and not about its file, which could be replaced in between. */
static int is_trusted(pid_t pid) {
  int trusted = 0;
  CFNumberRef number = NULL;
  CFDictionaryRef attributes = NULL;
  SecCodeRef code = NULL;
  SecRequirementRef requirement = create_requirement();
  if (requirement == NULL) return 0;
  number = CFNumberCreate(NULL, kCFNumberIntType, &pid);
  if (number == NULL) goto done;
  const void *keys[] = { kSecGuestAttributePid };
  const void *values[] = { number };
  attributes = CFDictionaryCreate(
    NULL, keys, values, 1, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks
  );
  if (attributes == NULL) goto done;
  if (SecCodeCopyGuestWithAttributes(NULL, attributes, kSecCSDefaultFlags, &code) != errSecSuccess) goto done;
  trusted = SecCodeCheckValidity(code, kSecCSDefaultFlags, requirement) == errSecSuccess;
done:
  if (code != NULL) CFRelease(code);
  if (attributes != NULL) CFRelease(attributes);
  if (number != NULL) CFRelease(number);
  CFRelease(requirement);
  return trusted;
}
`;

/** Starts the program, hands it every signal and ends the way it ended. */
export const SUPERVISE_SOURCE = `static volatile sig_atomic_t g_child_pid = 0;

/*
 * SIGKILL and SIGSTOP cannot be caught and SIGCHLD reports our own child. A fault in the launcher
 * has to end it: a handler that returns would run the faulting instruction again forever.
 */
static int is_forwarded(int signo) {
  switch (signo) {
    case SIGKILL: case SIGSTOP: case SIGCHLD:
    case SIGSEGV: case SIGBUS: case SIGILL: case SIGFPE: case SIGTRAP:
      return 0;
    default:
      return 1;
  }
}

static void forward_signal(int signo) {
  int saved_errno = errno;
  pid_t child = (pid_t)g_child_pid;
  if (child > 0) (void)kill(child, signo);
  errno = saved_errno;
}

/* launchd then records a crash or a kill of the program as one. */
static int die_like_child(int signo) {
  struct sigaction fallback;
  memset(&fallback, 0, sizeof(fallback));
  fallback.sa_handler = SIG_DFL;
  (void)sigemptyset(&fallback.sa_mask);
  (void)sigaction(signo, &fallback, NULL);
  sigset_t only;
  (void)sigemptyset(&only);
  (void)sigaddset(&only, signo);
  (void)sigprocmask(SIG_UNBLOCK, &only, NULL);
  (void)raise(signo);
  return 128 + signo;
}

/* The program must not outlive a launcher that cannot look after it. */
static int abandon_child(pid_t child, int code) {
  int status = 0;
  (void)kill(child, SIGKILL);
  while (waitpid(child, &status, 0) < 0 && errno == EINTR) {
  }
  return code;
}

static int supervise(char *program, char **child_argv) {
  /* A signal that is already ignored stays so: the program inherits that choice. */
  sigset_t forwarded;
  sigset_t previous;
  if (sigemptyset(&forwarded) != 0) return 126;
  for (int signo = 1; signo < NSIG; signo++) {
    struct sigaction inherited;
    if (!is_forwarded(signo) || sigaction(signo, NULL, &inherited) != 0) continue;
    if (inherited.sa_handler != SIG_IGN) (void)sigaddset(&forwarded, signo);
  }
  /* Blocked until the program's PID is known, so that none is lost. */
  if (sigprocmask(SIG_BLOCK, &forwarded, &previous) != 0) return 126;
  struct sigaction action;
  memset(&action, 0, sizeof(action));
  action.sa_handler = forward_signal;
  action.sa_mask = forwarded;
  for (int signo = 1; signo < NSIG; signo++) {
    if (sigismember(&forwarded, signo) == 1) (void)sigaction(signo, &action, NULL);
  }

  posix_spawnattr_t attr;
  if (posix_spawnattr_init(&attr) != 0) return 126;
  if (posix_spawnattr_setsigmask(&attr, &previous) != 0 ||
      posix_spawnattr_setflags(&attr, SPAWN_FLAGS) != 0) {
    (void)posix_spawnattr_destroy(&attr);
    return 126;
  }
  pid_t child = 0;
  int failure = posix_spawn(&child, program, NULL, &attr, child_argv, environ);
  (void)posix_spawnattr_destroy(&attr);
  if (failure != 0 || child <= 0) {
    (void)fprintf(stderr, "launcher: cannot start %s: %s\\n", program, strerror(failure));
    return 127;
  }
  BEFORE_RUN
  g_child_pid = (sig_atomic_t)child;
  if (sigprocmask(SIG_SETMASK, &previous, NULL) != 0) return abandon_child(child, 126);

  /* Waits without collecting it, so a signal never reaches a process that got its PID. */
  siginfo_t ended;
  while (waitid(P_PID, (id_t)child, &ended, WEXITED | WNOWAIT) != 0) {
    if (errno != EINTR) return abandon_child(child, 126);
  }
  if (sigprocmask(SIG_BLOCK, &forwarded, NULL) != 0) return abandon_child(child, 126);
  g_child_pid = 0;
  int status = 0;
  while (waitpid(child, &status, 0) < 0) {
    if (errno != EINTR) return 126;
  }
  if (WIFEXITED(status)) return WEXITSTATUS(status);
  if (WIFSIGNALED(status)) return die_like_child(WTERMSIG(status));
  return 1;
}
`;

/** Lets the program run only when its signature is trusted; until then it has run nothing. */
export const CHECK_BEFORE_RUN = `if (!is_trusted(child)) {
    (void)fprintf(stderr, "launcher: refused %s: it is not signed as the program of this app\\n", program);
    return abandon_child(child, ${LAUNCHER_EXIT_FOREIGN_PROGRAM});
  }
  if (kill(child, SIGCONT) != 0) return abandon_child(child, 126);`;
