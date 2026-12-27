/*
 * Native POSIX C11 owner-loss guard for stitchkit/process (`--stitchkit-owner-loss-guard-v1`).
 *
 * Keeps a tiny static/system binary as the process-group/session leader of a guarded child
 * instead of re-spawning the host Bun/Node runtime. Monitors owner liveness strictly via
 * EOF/POLLHUP on inherited control descriptor 3 (never PR_SET_PDEATHSIG, which fires falsely
 * on Linux when a subthread of the owner exits).
 */

#if defined(__linux__)
#  define _POSIX_C_SOURCE 200809L
#  define _GNU_SOURCE
#elif defined(__APPLE__)
#  define _DARWIN_C_SOURCE
#else
#  define _POSIX_C_SOURCE 200809L
#endif

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#if defined(__linux__)
#  include <dirent.h>
#elif defined(__APPLE__)
#  include <sys/proc.h>
#  include <sys/sysctl.h>
#endif

extern char **environ;

#define CONTROL_FD 3
#define EXPECTED_CWD_FD 4
#define OWNER_LOSS_FLAG "--stitchkit-owner-loss-guard-v1"
#define CWD_FD_FLAG "--stitchkit-cwd-fd"
#define CARRIED_PREFIX "__STITCHKIT_CARRIED_"
#define CARRIES_MARK "__STITCHKIT_CARRIES"
#define LOST_OWNER_TIMEOUT_SEC 5
#define LOST_OWNER_TIMEOUT_MS 5000

/* Retained in .rodata so stitchkit/process can verify standalone native guard binaries. */
static const char NATIVE_GUARD_MARKER[] = "stitchkit-owner-loss-guard-v1-native";
static const char *volatile g_guard_marker_anchor = NATIVE_GUARD_MARKER;

static volatile sig_atomic_t g_self_pid = 0;
static volatile sig_atomic_t g_sigpipe_w = -1;

static void on_alarm_kill_group(int sig) {
  (void)sig;
  pid_t self = (pid_t)g_self_pid;
  if (self > 1) {
    (void)kill(-self, SIGKILL);
  }
  _exit(137);
}

static void on_signal_notify(int sig) {
  int saved = errno;
  int fd = (int)g_sigpipe_w;
  if (fd >= 0) {
    unsigned char byte = (unsigned char)sig;
    ssize_t r;
    do {
      r = write(fd, &byte, 1);
    } while (r < 0 && errno == EINTR);
  }
  errno = saved;
}

static int set_cloexec(int fd) {
  int flags = fcntl(fd, F_GETFD);
  if (flags < 0) return -1;
  return fcntl(fd, F_SETFD, flags | FD_CLOEXEC);
}

static int set_nonblock(int fd) {
  int flags = fcntl(fd, F_GETFL);
  if (flags < 0) return -1;
  return fcntl(fd, F_SETFL, flags | O_NONBLOCK);
}

static bool write_all(int fd, const char *buf, size_t len) {
  size_t off = 0;
  while (off < len) {
    ssize_t n = write(fd, buf + off, len - off);
    if (n < 0) {
      if (errno == EINTR) continue;
      return false;
    }
    if (n == 0) return false;
    off += (size_t)n;
  }
  return true;
}

static const char *errno_code_name(int err) {
  switch (err) {
    case ENOENT: return "ENOENT";
    case EACCES: return "EACCES";
    case ENOTDIR: return "ENOTDIR";
    case ENOEXEC: return "ENOEXEC";
    case E2BIG: return "E2BIG";
    case EPERM: return "EPERM";
    case ENOMEM: return "ENOMEM";
    case EMFILE: return "EMFILE";
    case ENFILE: return "ENFILE";
    case EAGAIN: return "EAGAIN";
    case EBADF: return "EBADF";
    case ELOOP: return "ELOOP";
    case ENAMETOOLONG: return "ENAMETOOLONG";
    case EISDIR: return "EISDIR";
    case EINVAL: return "EINVAL";
    case ESRCH: return "ESRCH";
    case EIO: return "EIO";
    default: return NULL;
  }
}

static size_t json_escape(const char *src, char *dst, size_t dst_cap) {
  size_t out = 0;
  for (size_t i = 0; src[i] != '\0'; i++) {
    unsigned char c = (unsigned char)src[i];
    const char *esc = NULL;
    char hex[7];
    if (c == '"') esc = "\\\"";
    else if (c == '\\') esc = "\\\\";
    else if (c == '\b') esc = "\\b";
    else if (c == '\f') esc = "\\f";
    else if (c == '\n') esc = "\\n";
    else if (c == '\r') esc = "\\r";
    else if (c == '\t') esc = "\\t";
    else if (c < 0x20) {
      snprintf(hex, sizeof(hex), "\\u%04x", (unsigned int)c);
      esc = hex;
    }
    if (esc != NULL) {
      size_t elen = strlen(esc);
      if (out + elen >= dst_cap) break;
      memcpy(dst + out, esc, elen);
      out += elen;
    } else {
      if (out + 1 >= dst_cap) break;
      dst[out++] = (char)c;
    }
  }
  if (dst_cap > 0) dst[out] = '\0';
  return out;
}

static void send_unavailable_and_exit(const char *message, int err) {
  char escaped[900];
  char payload[1200];
  json_escape(message != NULL && message[0] != '\0' ? message : "Command could not start",
              escaped, sizeof(escaped));
  const char *code = err != 0 ? errno_code_name(err) : NULL;
  int len;
  if (code != NULL) {
    len = snprintf(payload, sizeof(payload),
                   "{\"kind\":\"unavailable\",\"message\":\"%s\",\"code\":\"%s\"}\n",
                   escaped, code);
  } else {
    len = snprintf(payload, sizeof(payload),
                   "{\"kind\":\"unavailable\",\"message\":\"%s\"}\n",
                   escaped);
  }
  if (len > 0) {
    size_t n = (size_t)len < sizeof(payload) ? (size_t)len : sizeof(payload) - 1;
    (void)write_all(CONTROL_FD, payload, n);
  }
  (void)close(CONTROL_FD);
  _exit(127);
}

static bool send_started(pid_t child_pid) {
  char payload[128];
  int len = snprintf(payload, sizeof(payload), "{\"kind\":\"started\",\"pid\":%lld}\n",
                     (long long)child_pid);
  if (len <= 0 || (size_t)len >= sizeof(payload)) return false;
  return write_all(CONTROL_FD, payload, (size_t)len);
}

/* --- Carried environment unpacking (`__STITCHKIT_CARRIES` / `__STITCHKIT_CARRIED_*`) --- */

typedef struct {
  char **items;
  size_t len;
  size_t cap;
} StrList;

static bool strlist_push(StrList *list, char *value) {
  if (list->len == list->cap) {
    size_t next_cap = list->cap == 0 ? 32 : list->cap * 2;
    char **next = realloc(list->items, next_cap * sizeof(char *));
    if (next == NULL) return false;
    list->items = next;
    list->cap = next_cap;
  }
  list->items[list->len++] = value;
  return true;
}

static bool strlist_set_env(StrList *env, const char *name, size_t name_len, const char *val) {
  size_t val_len = strlen(val);
  char *entry = malloc(name_len + 1 + val_len + 1);
  if (entry == NULL) return false;
  memcpy(entry, name, name_len);
  entry[name_len] = '=';
  memcpy(entry + name_len + 1, val, val_len + 1);

  for (size_t i = 0; i < env->len; i++) {
    if (strncmp(env->items[i], name, name_len) == 0 && env->items[i][name_len] == '=') {
      free(env->items[i]);
      env->items[i] = entry;
      return true;
    }
  }
  if (!strlist_push(env, entry)) {
    free(entry);
    return false;
  }
  return true;
}

static bool name_in_csv(const char *csv, const char *name, size_t name_len) {
  if (csv == NULL) return false;
  const char *p = csv;
  while (*p != '\0') {
    const char *comma = strchr(p, ',');
    size_t seg_len = comma != NULL ? (size_t)(comma - p) : strlen(p);
    if (seg_len == name_len && memcmp(p, name, name_len) == 0) return true;
    if (comma == NULL) break;
    p = comma + 1;
  }
  return false;
}

static char **unpack_carried_env(const char **out_path) {
  const char *mark = NULL;
  size_t mark_len = strlen(CARRIES_MARK);
  size_t carried_len = strlen(CARRIED_PREFIX);

  for (char **ep = environ; ep != NULL && *ep != NULL; ep++) {
    if (strncmp(*ep, CARRIES_MARK, mark_len) == 0 && (*ep)[mark_len] == '=') {
      mark = *ep + mark_len + 1;
      break;
    }
  }
  if (mark == NULL) return NULL;

  StrList env = {0};
  /* Pass 1: variables added on the way (not in own list, not CARRIES_MARK, not CARRIED_*). */
  for (char **ep = environ; ep != NULL && *ep != NULL; ep++) {
    const char *eq = strchr(*ep, '=');
    if (eq == NULL) continue;
    size_t nlen = (size_t)(eq - *ep);
    if (nlen == mark_len && memcmp(*ep, CARRIES_MARK, mark_len) == 0) continue;
    if (name_in_csv(mark, *ep, nlen)) continue;
    if (nlen >= carried_len && memcmp(*ep, CARRIED_PREFIX, carried_len) == 0) continue;
    if (!strlist_set_env(&env, *ep, nlen, eq + 1)) return NULL;
  }
  /* Pass 2: carried variables override any added variable of the same name. */
  for (char **ep = environ; ep != NULL && *ep != NULL; ep++) {
    const char *eq = strchr(*ep, '=');
    if (eq == NULL) continue;
    size_t nlen = (size_t)(eq - *ep);
    if (nlen <= carried_len || memcmp(*ep, CARRIED_PREFIX, carried_len) != 0) continue;
    const char *real_name = *ep + carried_len;
    size_t real_len = nlen - carried_len;
    if (!strlist_set_env(&env, real_name, real_len, eq + 1)) return NULL;
  }

  *out_path = NULL;
  for (size_t i = 0; i < env.len; i++) {
    if (strncmp(env.items[i], "PATH=", 5) == 0) {
      *out_path = env.items[i] + 5;
      break;
    }
  }
  if (!strlist_push(&env, NULL)) return NULL;
  return env.items;
}

/* --- Executable resolution strictly along targetEnv.PATH --- */

static char *resolve_executable_in_path(const char *executable, const char *target_path,
                                        int *out_err) {
  if (executable == NULL || executable[0] == '\0') {
    *out_err = ENOENT;
    return NULL;
  }
  if (strchr(executable, '/') != NULL) {
    char *dup = strdup(executable);
    if (dup == NULL) *out_err = ENOMEM;
    return dup;
  }
  if (target_path == NULL || target_path[0] == '\0') {
    *out_err = ENOENT;
    return NULL;
  }

  size_t exec_len = strlen(executable);
  int saw_eacces = 0;
  const char *p = target_path;
  while (*p != '\0') {
    const char *colon = strchr(p, ':');
    size_t dir_len = colon != NULL ? (size_t)(colon - p) : strlen(p);
    if (dir_len > 0) {
      bool need_slash = p[dir_len - 1] != '/';
      size_t total = dir_len + (need_slash ? 1 : 0) + exec_len + 1;
      char *candidate = malloc(total);
      if (candidate == NULL) {
        *out_err = ENOMEM;
        return NULL;
      }
      memcpy(candidate, p, dir_len);
      size_t pos = dir_len;
      if (need_slash) candidate[pos++] = '/';
      memcpy(candidate + pos, executable, exec_len + 1);

      struct stat st;
      if (stat(candidate, &st) == 0) {
        if (!S_ISDIR(st.st_mode)) {
          if (access(candidate, X_OK) == 0) return candidate;
          if (errno == EACCES) saw_eacces = 1;
        } else {
          saw_eacces = 1;
        }
      }
      free(candidate);
    }
    if (colon == NULL) break;
    p = colon + 1;
  }

  *out_err = saw_eacces ? EACCES : ENOENT;
  return NULL;
}

/* --- Process table and SIGSTOP fixed-point tree termination on owner loss --- */

typedef struct {
  pid_t pid;
  pid_t ppid;
  pid_t pgid;
  pid_t sid;
  bool leads_session;
  bool ended;
  uint64_t start_sec;
  uint64_t start_sub;
} ProcRow;

typedef struct {
  pid_t pid;
  uint64_t start_sec;
  uint64_t start_sub;
} ProcId;

typedef struct {
  ProcId *items;
  size_t len;
  size_t cap;
} ProcIdSet;

static bool procid_has(const ProcIdSet *set, pid_t pid, uint64_t s1, uint64_t s2) {
  for (size_t i = 0; i < set->len; i++) {
    if (set->items[i].pid == pid && set->items[i].start_sec == s1 &&
        set->items[i].start_sub == s2) {
      return true;
    }
  }
  return false;
}

static void procid_add(ProcIdSet *set, pid_t pid, uint64_t s1, uint64_t s2) {
  if (procid_has(set, pid, s1, s2)) return;
  if (set->len == set->cap) {
    size_t next_cap = set->cap == 0 ? 32 : set->cap * 2;
    ProcId *next = realloc(set->items, next_cap * sizeof(ProcId));
    if (next == NULL) return;
    set->items = next;
    set->cap = next_cap;
  }
  set->items[set->len++] = (ProcId){.pid = pid, .start_sec = s1, .start_sub = s2};
}

static uint64_t monotonic_ms(void) {
  struct timespec ts;
  if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
  return (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)(ts.tv_nsec / 1000000L);
}

#if defined(__linux__)

static bool parse_linux_stat(pid_t pid, const char *buf, ProcRow *row) {
  const char *rparen = strrchr(buf, ')');
  if (rparen == NULL || rparen[1] != ' ') return false;
  const char *p = rparen + 2;
  char state = *p;
  if (state == '\0') return false;
  p++;
  long long vals[20];
  int count = 0;
  while (count < 20) {
    while (*p == ' ' || *p == '\t') p++;
    if (*p == '\0' || *p == '\n') break;
    char *end = NULL;
    vals[count] = strtoll(p, &end, 10);
    if (end == p) return false;
    p = end;
    count++;
  }
  /* After state (field 3): vals[0]=ppid(4), vals[1]=pgrp(5), vals[2]=sid(6), vals[18]=starttime(22). */
  if (count < 19) return false;
  row->pid = pid;
  row->ppid = (pid_t)vals[0];
  row->pgid = (pid_t)vals[1];
  row->sid = (pid_t)vals[2];
  row->leads_session = (row->sid == pid);
  row->ended = (state == 'Z' || state == 'X');
  row->start_sec = (uint64_t)vals[18];
  row->start_sub = 0;
  return true;
}

static ProcRow *read_process_table(size_t *out_count) {
  *out_count = 0;
  DIR *dir = opendir("/proc");
  if (dir == NULL) return NULL;
  size_t cap = 128;
  size_t len = 0;
  ProcRow *rows = malloc(cap * sizeof(ProcRow));
  if (rows == NULL) {
    closedir(dir);
    return NULL;
  }

  struct dirent *ent;
  while ((ent = readdir(dir)) != NULL) {
    if (ent->d_name[0] < '0' || ent->d_name[0] > '9') continue;
    char *end = NULL;
    long pid_val = strtol(ent->d_name, &end, 10);
    if (end == ent->d_name || *end != '\0' || pid_val <= 0) continue;

    char path[64];
    snprintf(path, sizeof(path), "/proc/%ld/stat", pid_val);
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) continue;
    char buf[1024];
    ssize_t n = read(fd, buf, sizeof(buf) - 1);
    close(fd);
    if (n <= 0) continue;
    buf[n] = '\0';

    ProcRow row;
    if (!parse_linux_stat((pid_t)pid_val, buf, &row)) continue;
    if (len == cap) {
      cap *= 2;
      ProcRow *next = realloc(rows, cap * sizeof(ProcRow));
      if (next == NULL) break;
      rows = next;
    }
    rows[len++] = row;
  }
  closedir(dir);
  *out_count = len;
  return rows;
}

#elif defined(__APPLE__)

static ProcRow *read_process_table(size_t *out_count) {
  *out_count = 0;
  int name[3] = {CTL_KERN, KERN_PROC, KERN_PROC_ALL};
  struct kinfo_proc *table = NULL;
  size_t kcount = 0;

  for (int attempt = 0; attempt < 8; attempt++) {
    size_t size = 0;
    if (sysctl(name, 3, NULL, &size, NULL, 0) < 0) return NULL;
    size += 64 * sizeof(struct kinfo_proc);
    table = malloc(size);
    if (table == NULL) return NULL;
    if (sysctl(name, 3, table, &size, NULL, 0) == 0) {
      kcount = size / sizeof(struct kinfo_proc);
      break;
    }
    int saved = errno;
    free(table);
    table = NULL;
    if (saved != ENOMEM) return NULL;
  }
  if (table == NULL) return NULL;

  ProcRow *rows = malloc((kcount > 0 ? kcount : 1) * sizeof(ProcRow));
  if (rows == NULL) {
    free(table);
    return NULL;
  }
  size_t len = 0;
  for (size_t i = 0; i < kcount; i++) {
    const struct kinfo_proc *entry = &table[i];
    pid_t pid = entry->kp_proc.p_pid;
    if (pid <= 0) continue;
    pid_t sid = getsid(pid);
    rows[len++] = (ProcRow){
      .pid = pid,
      .ppid = entry->kp_eproc.e_ppid,
      .pgid = entry->kp_eproc.e_pgid,
      .sid = sid > 0 ? sid : 0,
      .leads_session = (entry->kp_eproc.e_flag & EPROC_SLEADER) != 0,
      .ended = (entry->kp_proc.p_stat == SZOMB),
      .start_sec = (uint64_t)entry->kp_proc.p_starttime.tv_sec,
      .start_sub = (uint64_t)entry->kp_proc.p_starttime.tv_usec,
    };
  }
  free(table);
  *out_count = len;
  return rows;
}

#else

static ProcRow *read_process_table(size_t *out_count) {
  *out_count = 0;
  return NULL;
}

#endif

static bool pid_in_array(const pid_t *arr, size_t len, pid_t target) {
  for (size_t i = 0; i < len; i++) {
    if (arr[i] == target) return true;
  }
  return false;
}

static void end_command_of_lost_owner(void) {
  pid_t my_pid = getpid();
  g_self_pid = my_pid;
  struct sigaction sa;
  memset(&sa, 0, sizeof(sa));
  sa.sa_handler = on_alarm_kill_group;
  (void)sigaction(SIGALRM, &sa, NULL);
  (void)alarm(LOST_OWNER_TIMEOUT_SEC);

  uint64_t deadline = monotonic_ms() + LOST_OWNER_TIMEOUT_MS;
  ProcIdSet frozen = {0};
  ProcIdSet remembered = {0};
  ProcRow *last_rows = NULL;
  bool *last_members = NULL;
  size_t last_count = 0;

  while (monotonic_ms() < deadline) {
    size_t count = 0;
    ProcRow *rows = read_process_table(&count);
    if (rows == NULL) break;

    bool *member = calloc(count > 0 ? count : 1, sizeof(bool));
    pid_t *groups = malloc((count + 2) * sizeof(pid_t));
    pid_t *member_pids = malloc((count + 2) * sizeof(pid_t));
    if (member == NULL || groups == NULL || member_pids == NULL) {
      free(member);
      free(groups);
      free(member_pids);
      free(rows);
      break;
    }

    size_t group_len = 0;
    size_t member_len = 0;
    groups[group_len++] = my_pid;
    member_pids[member_len++] = my_pid;

    bool grown = true;
    while (grown) {
      grown = false;
      for (size_t i = 0; i < count; i++) {
        if (member[i]) continue;
        const ProcRow *r = &rows[i];
        bool ours = false;
        if (procid_has(&remembered, r->pid, r->start_sec, r->start_sub)) {
          ours = true;
        } else if (r->sid > 0) {
          ours = (r->sid == my_pid);
        } else {
          ours = !(r->leads_session && r->pid != my_pid) &&
                 (pid_in_array(groups, group_len, r->pgid) ||
                  pid_in_array(member_pids, member_len, r->ppid));
        }
        if (!ours) continue;
        member[i] = true;
        if (!pid_in_array(member_pids, member_len, r->pid)) {
          member_pids[member_len++] = r->pid;
        }
        if (r->pgid > 0 && !pid_in_array(groups, group_len, r->pgid)) {
          groups[group_len++] = r->pgid;
        }
        if (r->pgid != my_pid && !r->ended) {
          procid_add(&remembered, r->pid, r->start_sec, r->start_sub);
        }
        grown = true;
      }
    }

    free(groups);
    free(member_pids);
    free(last_rows);
    free(last_members);
    last_rows = rows;
    last_members = member;
    last_count = count;

    size_t newly_stopped = 0;
    for (size_t i = 0; i < count; i++) {
      if (!member[i]) continue;
      const ProcRow *r = &rows[i];
      if (r->ended || r->pid == my_pid) continue;
      if (procid_has(&frozen, r->pid, r->start_sec, r->start_sub)) continue;
      (void)kill(r->pid, SIGSTOP);
      procid_add(&frozen, r->pid, r->start_sec, r->start_sub);
      newly_stopped++;
    }
    if (newly_stopped == 0) break;
  }

  for (size_t i = 0; i < last_count; i++) {
    if (!last_members[i]) continue;
    const ProcRow *r = &last_rows[i];
    if (r->pgid != my_pid && !r->ended && r->pid != my_pid) {
      (void)kill(r->pid, SIGKILL);
    }
  }
  free(last_rows);
  free(last_members);
  free(frozen.items);
  free(remembered.items);

  (void)kill(-my_pid, SIGKILL);
  _exit(137);
}

/* --- Main protocol execution --- */

static const int FORWARDED_SIGNALS[] = {
  SIGTERM, SIGINT, SIGHUP, SIGQUIT, SIGUSR1, SIGUSR2
};

static void mirror_child_exit(int status) {
  (void)close(CONTROL_FD);
  if (WIFSIGNALED(status)) {
    int sig = WTERMSIG(status);
    sigset_t set;
    sigemptyset(&set);
    sigaddset(&set, sig);
    (void)sigprocmask(SIG_UNBLOCK, &set, NULL);
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = SIG_DFL;
    (void)sigaction(sig, &sa, NULL);
    (void)kill(getpid(), sig);
    _exit(128 + sig);
  }
  if (WIFEXITED(status)) {
    _exit(WEXITSTATUS(status));
  }
  _exit(1);
}

int main(int argc, char **argv) {
  /* Reference the volatile anchor so -O2 never strips NATIVE_GUARD_MARKER from .rodata. */
  if (g_guard_marker_anchor[0] == '\0') _exit(127);

  /* Immediately ensure control fd 3 is never inherited by the guarded command. */
  (void)set_cloexec(CONTROL_FD);
  (void)signal(SIGPIPE, SIG_IGN);

  if (argc < 4 || strcmp(argv[1], OWNER_LOSS_FLAG) != 0) {
    send_unavailable_and_exit("Owner-loss guard received an invalid invocation", 0);
  }

  const char *signal_target = argv[2];
  bool forward_to_leader = false;
  if (strcmp(signal_target, "leader") == 0) {
    forward_to_leader = true;
  } else if (strcmp(signal_target, "group") != 0) {
    send_unavailable_and_exit("Owner-loss guard received an invalid invocation", 0);
  }

  int cmd_index = 3;
  bool has_cwd_fd = false;
  if (cmd_index < argc && strcmp(argv[cmd_index], CWD_FD_FLAG) == 0) {
    if (cmd_index + 2 >= argc || strcmp(argv[cmd_index + 1], "4") != 0) {
      send_unavailable_and_exit("Invalid command directory descriptor", 0);
    }
    has_cwd_fd = true;
    (void)set_cloexec(EXPECTED_CWD_FD);
    cmd_index += 2;
  }
  if (cmd_index >= argc || argv[cmd_index] == NULL || argv[cmd_index][0] == '\0') {
    send_unavailable_and_exit("Owner-loss guard received an invalid invocation", 0);
  }

  const char *target_path = NULL;
  char **target_envp = unpack_carried_env(&target_path);
  if (target_envp == NULL) {
    send_unavailable_and_exit("The environment of the command is missing", 0);
  }

  if (has_cwd_fd) {
    if (fchdir(EXPECTED_CWD_FD) != 0) {
      int err = errno;
      (void)close(EXPECTED_CWD_FD);
      send_unavailable_and_exit(strerror(err), err);
    }
    (void)close(EXPECTED_CWD_FD);
  }

  int resolve_err = 0;
  char *resolved_exec = resolve_executable_in_path(argv[cmd_index], target_path, &resolve_err);
  if (resolved_exec == NULL) {
    char msg[512];
    snprintf(msg, sizeof(msg), "Command not found on PATH: %s", argv[cmd_index]);
    send_unavailable_and_exit(msg, resolve_err);
  }

  int errpipe[2];
  if (pipe(errpipe) != 0) {
    int err = errno;
    send_unavailable_and_exit(strerror(err), err);
  }
  (void)set_cloexec(errpipe[0]);
  (void)set_cloexec(errpipe[1]);

  int sigpipe[2];
  if (pipe(sigpipe) != 0) {
    int err = errno;
    send_unavailable_and_exit(strerror(err), err);
  }
  (void)set_cloexec(sigpipe[0]);
  (void)set_cloexec(sigpipe[1]);
  (void)set_nonblock(sigpipe[0]);
  (void)set_nonblock(sigpipe[1]);
  g_sigpipe_w = sigpipe[1];

  sigset_t block_set;
  sigemptyset(&block_set);
  sigaddset(&block_set, SIGCHLD);
  if (forward_to_leader) {
    for (size_t i = 0; i < sizeof(FORWARDED_SIGNALS) / sizeof(FORWARDED_SIGNALS[0]); i++) {
      sigaddset(&block_set, FORWARDED_SIGNALS[i]);
    }
  }
  (void)sigprocmask(SIG_BLOCK, &block_set, NULL);

  struct sigaction sa;
  memset(&sa, 0, sizeof(sa));
  sa.sa_handler = on_signal_notify;
  sa.sa_flags = SA_RESTART;
  (void)sigaction(SIGCHLD, &sa, NULL);
  if (forward_to_leader) {
    for (size_t i = 0; i < sizeof(FORWARDED_SIGNALS) / sizeof(FORWARDED_SIGNALS[0]); i++) {
      (void)sigaction(FORWARDED_SIGNALS[i], &sa, NULL);
    }
  }

  pid_t child_pid = fork();
  if (child_pid < 0) {
    int err = errno;
    (void)close(errpipe[0]);
    (void)close(errpipe[1]);
    send_unavailable_and_exit(strerror(err), err);
  }

  if (child_pid == 0) {
    (void)close(errpipe[0]);
    (void)close(sigpipe[0]);
    (void)close(sigpipe[1]);
    (void)close(CONTROL_FD);
    if (has_cwd_fd) (void)close(EXPECTED_CWD_FD);

    struct sigaction dfl;
    memset(&dfl, 0, sizeof(dfl));
    dfl.sa_handler = SIG_DFL;
    (void)sigaction(SIGPIPE, &dfl, NULL);
    (void)sigaction(SIGXFSZ, &dfl, NULL);
    (void)sigaction(SIGCHLD, &dfl, NULL);
    for (size_t i = 0; i < sizeof(FORWARDED_SIGNALS) / sizeof(FORWARDED_SIGNALS[0]); i++) {
      (void)sigaction(FORWARDED_SIGNALS[i], &dfl, NULL);
    }
    sigset_t empty;
    sigemptyset(&empty);
    (void)sigprocmask(SIG_SETMASK, &empty, NULL);

    execve(resolved_exec, &argv[cmd_index], target_envp);
    int err = errno;
    (void)write_all(errpipe[1], (const char *)&err, sizeof(err));
    (void)close(errpipe[1]);
    _exit(127);
  }

  (void)close(errpipe[1]);
  int child_err = 0;
  size_t err_got = 0;
  while (err_got < sizeof(child_err)) {
    ssize_t n = read(errpipe[0], ((char *)&child_err) + err_got, sizeof(child_err) - err_got);
    if (n < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (n == 0) break;
    err_got += (size_t)n;
  }
  (void)close(errpipe[0]);

  if (err_got == sizeof(child_err) && child_err != 0) {
    int ignored_status = 0;
    while (waitpid(child_pid, &ignored_status, 0) < 0 && errno == EINTR) {}
    send_unavailable_and_exit(strerror(child_err), child_err);
  }

  if (!send_started(child_pid)) {
    end_command_of_lost_owner();
  }

  (void)set_nonblock(CONTROL_FD);
  (void)sigprocmask(SIG_UNBLOCK, &block_set, NULL);

  struct pollfd pfds[2];
  pfds[0].fd = CONTROL_FD;
  pfds[0].events = POLLIN;
  pfds[1].fd = sigpipe[0];
  pfds[1].events = POLLIN;

  for (;;) {
    pfds[0].revents = 0;
    pfds[1].revents = 0;
    int ready = poll(pfds, 2, -1);
    if (ready < 0) {
      if (errno == EINTR) continue;
      end_command_of_lost_owner();
    }

    if ((pfds[0].revents & (POLLHUP | POLLERR | POLLNVAL)) != 0) {
      end_command_of_lost_owner();
    }
    if ((pfds[0].revents & POLLIN) != 0) {
      char drain[64];
      for (;;) {
        ssize_t n = read(CONTROL_FD, drain, sizeof(drain));
        if (n > 0) continue;
        if (n == 0) end_command_of_lost_owner();
        if (errno == EINTR) continue;
        if (errno == EAGAIN || errno == EWOULDBLOCK) break;
        end_command_of_lost_owner();
      }
    }

    if ((pfds[1].revents & POLLIN) != 0) {
      unsigned char sigs[64];
      bool check_child = false;
      for (;;) {
        ssize_t n = read(sigpipe[0], sigs, sizeof(sigs));
        if (n > 0) {
          for (ssize_t i = 0; i < n; i++) {
            int sig = (int)sigs[i];
            if (sig == SIGCHLD) {
              check_child = true;
            } else if (forward_to_leader) {
              (void)kill(child_pid, sig);
            }
          }
          continue;
        }
        if (n < 0 && errno == EINTR) continue;
        break;
      }
      if (check_child) {
        int status = 0;
        pid_t w;
        do {
          w = waitpid(child_pid, &status, WNOHANG);
        } while (w < 0 && errno == EINTR);
        if (w == child_pid) {
          mirror_child_exit(status);
        }
      }
    }
  }
}
