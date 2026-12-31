/*
 * Every process of the machine in one read of the kernel, or the state of one, included by contained_files_darwin.c.
 * A command is stopped by this list, so reading it starts no other program: on a busy Mac one `ps`
 * may take longer than the whole stop is allowed to.
 */
#include <sys/proc.h>
#include <sys/sysctl.h>

/* The table may grow between asking for its size and reading it. */
#define PROCESS_TABLE_SPARE 64
#define PROCESS_TABLE_ATTEMPTS 8

static struct kinfo_proc *read_process_table(size_t *count) {
  int name[] = {CTL_KERN, KERN_PROC, KERN_PROC_ALL};
  for (int attempt = 0; attempt < PROCESS_TABLE_ATTEMPTS; attempt++) {
    size_t size = 0;
    if (sysctl(name, 3, NULL, &size, NULL, 0) < 0) return NULL;
    size += PROCESS_TABLE_SPARE * sizeof(struct kinfo_proc);
    struct kinfo_proc *table = malloc(size);
    if (table == NULL) {
      errno = ENOMEM;
      return NULL;
    }
    if (sysctl(name, 3, table, &size, NULL, 0) == 0) {
      *count = size / sizeof(struct kinfo_proc);
      return table;
    }
    int saved = errno;
    free(table);
    errno = saved;
    if (saved != ENOMEM) return NULL;
  }
  return NULL;
}

/*
 * A process that is exiting keeps the state it had, so by `p_stat` it looks like one that runs. It
 * runs nothing any more, and no signal hurries it: the kernel may hold it for hours.
 */
static const char *process_state(const struct extern_proc *process, bool found) {
  if (process->p_stat != SZOMB && (!found || (process->p_flag & P_WEXIT) != 0)) return "E";
  switch (process->p_stat) {
    case SIDL: return "I";
    case SRUN: return "R";
    case SSLEEP: return "S";
    case SSTOP: return "T";
    case SZOMB: return "Z";
    default: return "?";
  }
}

static void set_int32(napi_env env, napi_value object, const char *name, int32_t number) {
  napi_value value;
  napi_create_int32(env, number, &value);
  napi_set_named_property(env, object, name, value);
}

static void set_text(napi_env env, napi_value object, const char *name, const char *text) {
  napi_value value;
  napi_create_string_utf8(env, text, NAPI_AUTO_LENGTH, &value);
  napi_set_named_property(env, object, name, value);
}

static napi_value process_table(napi_env env, napi_callback_info info) {
  (void)info;
  size_t count = 0;
  struct kinfo_proc *table = read_process_table(&count);
  if (table == NULL) return fail(env, "sysctl");
  napi_value rows;
  napi_create_array(env, &rows);
  uint32_t written = 0;
  for (size_t index = 0; index < count; index++) {
    const struct kinfo_proc *entry = &table[index];
    pid_t pid = entry->kp_proc.p_pid;
    if (pid <= 0) continue;
    napi_value row, leads;
    napi_create_object(env, &row);
    set_int32(env, row, "pid", pid);
    set_int32(env, row, "ppid", entry->kp_eproc.e_ppid);
    set_int32(env, row, "pgid", entry->kp_eproc.e_pgid);
    /*
     * The kernel finds a process that is exiting or has ended no more, and names no session of it;
     * the caller then goes by its parent. It may have begun to exit after the table was read.
     */
    pid_t session = getsid(pid);
    bool found = session >= 0 || errno != ESRCH;
    if (session > 0) set_int32(env, row, "sid", session);
    napi_get_boolean(env, (entry->kp_eproc.e_flag & EPROC_SLEADER) != 0, &leads);
    napi_set_named_property(env, row, "leadsSession", leads);
    set_text(env, row, "state", process_state(&entry->kp_proc, found));
    char started[48];
    snprintf(started, sizeof(started), "%lld.%06d",
             (long long)entry->kp_proc.p_starttime.tv_sec,
             (int)entry->kp_proc.p_starttime.tv_usec);
    set_text(env, row, "started", started);
    napi_set_element(env, rows, written++, row);
  }
  free(table);
  return rows;
}

/* The state of one process, a zombie and one of another account too, or null when there is none. */
static napi_value process_state_of(napi_env env, napi_callback_info info) {
  napi_value values[1], state;
  size_t count = 1;
  int pid;
  if (napi_get_cb_info(env, info, &count, values, NULL, NULL) != napi_ok || count != 1 ||
      !integer_argument(env, values[0], &pid) || pid <= 0) {
    napi_throw_type_error(env, NULL, "Expected a positive process ID");
    return NULL;
  }
  int name[] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, pid};
  struct kinfo_proc entry = {0};
  size_t size = sizeof(entry);
  if (sysctl(name, 4, &entry, &size, NULL, 0) < 0) return fail(env, "sysctl");
  if (size < sizeof(entry) || entry.kp_proc.p_pid != pid) napi_get_null(env, &state);
  else
    napi_create_string_utf8(env, process_state(&entry.kp_proc, true), NAPI_AUTO_LENGTH, &state);
  return state;
}
