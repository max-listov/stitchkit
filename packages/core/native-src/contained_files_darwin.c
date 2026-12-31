#define _DARWIN_C_SOURCE
#define _POSIX_C_SOURCE 200809L

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <node_api.h>
#include <libproc.h>
#include <inttypes.h>
#include <limits.h>
#include <sys/resource.h>
#include <sys/sysctl.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static const char *filesystem_error_code(int code) {
  switch (code) {
    case EACCES: return "EACCES";
    case EPERM: return "EPERM";
    case EBADF: return "EBADF";
    case EIO: return "EIO";
    case EMFILE: return "EMFILE";
    case ENFILE: return "ENFILE";
    case ENOENT: return "ENOENT";
    case ENOTDIR: return "ENOTDIR";
    case ELOOP: return "ELOOP";
    case EISDIR: return "EISDIR";
    case EEXIST: return "EEXIST";
    case EXDEV: return "EXDEV";
    case EINVAL: return "EINVAL";
    case ESRCH: return "ESRCH";
    case EOPNOTSUPP: return "EOPNOTSUPP";
#if defined(ENOTSUP) && ENOTSUP != EOPNOTSUPP
    case ENOTSUP: return "ENOTSUP";
#endif
    default: return NULL;
  }
}

static napi_value fail(napi_env env, const char *operation) {
  const int code = errno;
  char message[512];
  snprintf(message, sizeof(message), "%s: %s", operation, strerror(code));
  napi_throw_error(env, filesystem_error_code(code), message);
  return NULL;
}

static bool integer_argument(napi_env env, napi_value value, int *result) {
  int32_t parsed;
  if (napi_get_value_int32(env, value, &parsed) != napi_ok) {
    napi_throw_type_error(env, NULL, "Expected an integer file descriptor");
    return false;
  }
  *result = parsed;
  return true;
}

static bool entry_argument(napi_env env, napi_value value, char **result) {
  size_t length;
  if (napi_get_value_string_utf8(env, value, NULL, 0, &length) != napi_ok) {
    napi_throw_type_error(env, NULL, "Expected a relative entry name");
    return false;
  }
  char *name = malloc(length + 1);
  if (name == NULL) {
    napi_throw_error(env, NULL, "Unable to allocate entry name");
    return false;
  }
  if (napi_get_value_string_utf8(env, value, name, length + 1, &length) != napi_ok) {
    free(name);
    napi_throw_type_error(env, NULL, "Expected a relative entry name");
    return false;
  }
  if (length == 0 || memchr(name, '\0', length) != NULL ||
      strcmp(name, ".") == 0 || strcmp(name, "..") == 0 ||
      strchr(name, '/') != NULL) {
    free(name);
    napi_throw_range_error(env, NULL, "Descriptor-relative entry names must be one safe segment");
    return false;
  }
  *result = name;
  return true;
}

static bool two_arguments(napi_env env, napi_callback_info info, napi_value values[2]) {
  size_t count = 2;
  if (napi_get_cb_info(env, info, &count, values, NULL, NULL) != napi_ok || count != 2) {
    napi_throw_type_error(env, NULL, "Expected two arguments");
    return false;
  }
  return true;
}

static napi_value open_named_at(napi_env env, napi_value directory_value, napi_value name_value,
                                int flags) {
  int directory;
  char *name = NULL;
  if (!integer_argument(env, directory_value, &directory) || !entry_argument(env, name_value, &name)) {
    return NULL;
  }
  int descriptor = openat(directory, name, flags | O_NOFOLLOW | O_CLOEXEC);
  int saved = errno;
  free(name);
  if (descriptor < 0) {
    errno = saved;
    return fail(env, "openat");
  }
  napi_value result;
  napi_create_int32(env, descriptor, &result);
  return result;
}

static napi_value open_at(napi_env env, napi_callback_info info, int flags) {
  napi_value values[2];
  if (!two_arguments(env, info, values)) return NULL;
  return open_named_at(env, values[0], values[1], flags);
}

static napi_value open_directory_at(napi_env env, napi_callback_info info) {
  napi_value values[3];
  size_t count = 3;
  bool search_only;
  if (napi_get_cb_info(env, info, &count, values, NULL, NULL) != napi_ok || count != 3 ||
      napi_get_value_bool(env, values[2], &search_only) != napi_ok) {
    napi_throw_type_error(env, NULL, "Expected directory, entry name and search-only boolean");
    return NULL;
  }
  return open_named_at(env, values[0], values[1], (search_only ? O_SEARCH : O_RDONLY) | O_DIRECTORY);
}

static napi_value reopen_directory(napi_env env, napi_callback_info info) {
  napi_value values[2];
  if (!two_arguments(env, info, values)) return NULL;
  int directory;
  bool search_only;
  if (!integer_argument(env, values[0], &directory) ||
      napi_get_value_bool(env, values[1], &search_only) != napi_ok) {
    napi_throw_type_error(env, NULL, "Expected directory and search-only boolean");
    return NULL;
  }
  int descriptor = openat(directory, ".", (search_only ? O_SEARCH : O_RDONLY) |
                          O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (descriptor < 0) return fail(env, "openat directory capability");
  napi_value result;
  napi_create_int32(env, descriptor, &result);
  return result;
}

static napi_value open_file_at(napi_env env, napi_callback_info info) {
  return open_at(env, info, O_RDONLY | O_NONBLOCK);
}

/* Used only by the isolated command guard, never in the application process. */
static napi_value change_directory(napi_env env, napi_callback_info info) {
  napi_value value;
  size_t count = 1;
  int directory;
  if (napi_get_cb_info(env, info, &count, &value, NULL, NULL) != napi_ok || count != 1) {
    napi_throw_type_error(env, NULL, "Expected one directory descriptor");
    return NULL;
  }
  if (!integer_argument(env, value, &directory)) return NULL;
  if (fchdir(directory) < 0) return fail(env, "fchdir");
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

static napi_value create_file_at(napi_env env, napi_callback_info info) {
  napi_value values[3];
  size_t count = 3;
  if (napi_get_cb_info(env, info, &count, values, NULL, NULL) != napi_ok || count != 3) {
    napi_throw_type_error(env, NULL, "Expected directory, entry name and mode");
    return NULL;
  }
  int directory;
  int32_t mode;
  char *name = NULL;
  if (!integer_argument(env, values[0], &directory) || !entry_argument(env, values[1], &name) ||
      napi_get_value_int32(env, values[2], &mode) != napi_ok) {
    free(name);
    napi_throw_type_error(env, NULL, "Expected an integer mode");
    return NULL;
  }
  int descriptor = openat(directory, name,
                          O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC,
                          (mode_t)mode);
  int saved = errno;
  free(name);
  if (descriptor < 0) {
    errno = saved;
    return fail(env, "openat create");
  }
  napi_value result;
  napi_create_int32(env, descriptor, &result);
  return result;
}

static napi_value stat_object(napi_env env, const struct stat *metadata) {
  napi_value result;
  napi_create_object(env, &result);
  napi_value mode;
  napi_create_uint32(env, (uint32_t)metadata->st_mode, &mode);
  napi_set_named_property(env, result, "mode", mode);
  napi_value size;
  napi_create_double(env, (double)metadata->st_size, &size);
  napi_set_named_property(env, result, "size", size);
  return result;
}

static napi_value stat_at(napi_env env, napi_callback_info info) {
  napi_value values[2];
  if (!two_arguments(env, info, values)) return NULL;
  int directory;
  char *name;
  if (!integer_argument(env, values[0], &directory) || !entry_argument(env, values[1], &name)) {
    return NULL;
  }
  struct stat metadata;
  int status = fstatat(directory, name, &metadata, AT_SYMLINK_NOFOLLOW);
  int saved = errno;
  free(name);
  if (status < 0) {
    errno = saved;
    if (errno == ENOENT) {
      napi_value result;
      napi_get_null(env, &result);
      return result;
    }
    return fail(env, "fstatat");
  }
  return stat_object(env, &metadata);
}

static bool directory_progress(napi_env env, napi_value callback, bool entry) {
  if (callback == NULL) return true;
  napi_value receiver, argument, result;
  napi_get_undefined(env, &receiver);
  napi_get_boolean(env, entry, &argument);
  return napi_call_function(env, receiver, callback, 1, &argument, &result) == napi_ok;
}

static napi_value list_at(napi_env env, napi_callback_info info) {
  napi_value values[3];
  size_t count = 3;
  if (napi_get_cb_info(env, info, &count, values, NULL, NULL) != napi_ok || count < 1) {
    napi_throw_type_error(env, NULL, "Expected directory descriptor and optional entry limit");
    return NULL;
  }
  int directory;
  if (!integer_argument(env, values[0], &directory)) return NULL;
  napi_value progress = NULL;
  napi_valuetype progress_type;
  if (count > 2 && napi_typeof(env, values[2], &progress_type) == napi_ok &&
      progress_type != napi_undefined) {
    if (progress_type != napi_function) {
      napi_throw_type_error(env, NULL, "Directory progress must be a function");
      return NULL;
    }
    progress = values[2];
  }
  int limit = INT_MAX;
  napi_valuetype limit_type;
  if (count > 1 && napi_typeof(env, values[1], &limit_type) == napi_ok &&
      limit_type != napi_undefined &&
      (!integer_argument(env, values[1], &limit) || limit <= 0)) {
    napi_throw_range_error(env, NULL, "Entry limit must be positive");
    return NULL;
  }
  int duplicate = dup(directory);
  if (duplicate < 0) return fail(env, "dup");
  DIR *stream = fdopendir(duplicate);
  if (stream == NULL) {
    close(duplicate);
    return fail(env, "fdopendir");
  }
  napi_value result;
  napi_create_array(env, &result);
  uint32_t index = 0;
  uint32_t visited = 0;
  struct dirent *entry;
  /* readdir reports failure only through errno, and every call below may leave one behind. */
  errno = 0;
  while (visited < (uint32_t)limit) {
    if (!directory_progress(env, progress, false)) {
      closedir(stream);
      return NULL;
    }
    errno = 0;
    entry = readdir(stream);
    if (entry == NULL) break;
    if (strcmp(entry->d_name, ".") == 0 || strcmp(entry->d_name, "..") == 0) continue;
    visited++;
    if (!directory_progress(env, progress, true)) {
      closedir(stream);
      return NULL;
    }
    struct stat metadata;
    if (fstatat(directory, entry->d_name, &metadata, AT_SYMLINK_NOFOLLOW) < 0) {
      /* An entry removed after readdir returned it was simply not there. */
      if (errno == ENOENT) { errno = 0; continue; }
      int saved = errno;
      closedir(stream);
      errno = saved;
      return fail(env, "fstatat directory entry");
    }
    napi_value item = stat_object(env, &metadata);
    napi_value name;
    napi_create_string_utf8(env, entry->d_name, NAPI_AUTO_LENGTH, &name);
    napi_set_named_property(env, item, "name", name);
    napi_set_element(env, result, index++, item);
    errno = 0;
  }
  int saved = errno;
  closedir(stream);
  if (saved != 0) {
    errno = saved;
    return fail(env, "readdir");
  }
  return result;
}

static napi_value rename_at(napi_env env, napi_callback_info info) {
  napi_value values[3];
  size_t count = 3;
  if (napi_get_cb_info(env, info, &count, values, NULL, NULL) != napi_ok || count != 3) {
    napi_throw_type_error(env, NULL, "Expected directory and two entry names");
    return NULL;
  }
  int directory;
  char *source = NULL;
  char *target = NULL;
  if (!integer_argument(env, values[0], &directory) ||
      !entry_argument(env, values[1], &source) || !entry_argument(env, values[2], &target)) {
    free(source);
    free(target);
    return NULL;
  }
  int status = renameat(directory, source, directory, target);
  int saved = errno;
  free(source);
  free(target);
  if (status < 0) {
    errno = saved;
    return fail(env, "renameat");
  }
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

static napi_value unlink_at(napi_env env, napi_callback_info info) {
  napi_value values[2];
  if (!two_arguments(env, info, values)) return NULL;
  int directory;
  char *name;
  if (!integer_argument(env, values[0], &directory) || !entry_argument(env, values[1], &name)) {
    return NULL;
  }
  int status = unlinkat(directory, name, 0);
  int saved = errno;
  free(name);
  if (status < 0 && saved != ENOENT) {
    errno = saved;
    return fail(env, "unlinkat");
  }
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

/*
 * Create one directory through the pinned parent descriptor.
 *
 * `mkdirat` has no `O_NOFOLLOW` equivalent, so containment is not established
 * here: it is established by the `openDirectoryAt` that follows, which refuses
 * a symlink. `EEXIST` is returned to the caller rather than swallowed, because
 * a racing writer and an occupied name are different answers and only the
 * caller can tell them apart by opening what is there.
 */
static napi_value create_directory_at(napi_env env, napi_callback_info info) {
  napi_value values[3];
  size_t count = 3;
  if (napi_get_cb_info(env, info, &count, values, NULL, NULL) != napi_ok || count != 3) {
    napi_throw_type_error(env, NULL, "Expected directory, entry name and mode");
    return NULL;
  }
  int directory;
  int32_t mode;
  char *name = NULL;
  if (!integer_argument(env, values[0], &directory) || !entry_argument(env, values[1], &name) ||
      napi_get_value_int32(env, values[2], &mode) != napi_ok) {
    free(name);
    napi_throw_type_error(env, NULL, "Expected an integer mode");
    return NULL;
  }
  int outcome = mkdirat(directory, name, (mode_t)mode);
  int saved = errno;
  free(name);
  napi_value result;
  if (outcome < 0) {
    if (saved == EEXIST) {
      napi_get_boolean(env, false, &result);
      return result;
    }
    errno = saved;
    return fail(env, "mkdirat");
  }
  napi_get_boolean(env, true, &result);
  return result;
}

/* Boot epoch plus monotonic process birth: no wall-clock or locale inference. */
static napi_value process_identity(napi_env env, napi_callback_info info) {
  napi_value values[1];
  size_t count = 1;
  int pid;
  if (napi_get_cb_info(env, info, &count, values, NULL, NULL) != napi_ok || count != 1 ||
      !integer_argument(env, values[0], &pid) || pid <= 0) {
    napi_throw_type_error(env, NULL, "Expected a positive process ID");
    return NULL;
  }
  char boot[128] = {0};
  size_t boot_size = sizeof(boot);
  struct rusage_info_v0 usage = {0};
  if (sysctlbyname("kern.bootsessionuuid", boot, &boot_size, NULL, 0) != 0)
    return fail(env, "sysctl kern.bootsessionuuid");
  if (boot_size == 0 || boot_size > sizeof(boot) || boot[sizeof(boot) - 1] != 0) {
    napi_throw_error(env, "EINVAL", "Incomplete process boot identity");
    return NULL;
  }
  if (proc_pid_rusage(pid, RUSAGE_INFO_V0, (rusage_info_t *)&usage) != 0)
    return fail(env, "proc_pid_rusage");
  if (usage.ri_proc_start_abstime == 0) {
    napi_throw_error(env, "EINVAL", "Incomplete process start identity");
    return NULL;
  }
  char start[32];
  snprintf(start, sizeof(start), "%" PRIu64, usage.ri_proc_start_abstime);
  napi_value result, boot_value, start_value, platform_value, namespace_value;
  napi_create_object(env, &result);
  napi_create_string_utf8(env, boot, NAPI_AUTO_LENGTH, &boot_value);
  napi_create_string_utf8(env, start, NAPI_AUTO_LENGTH, &start_value);
  napi_create_string_utf8(env, "darwin", NAPI_AUTO_LENGTH, &platform_value);
  napi_create_string_utf8(env, "host", NAPI_AUTO_LENGTH, &namespace_value);
  napi_set_named_property(env, result, "bootId", boot_value);
  napi_set_named_property(env, result, "startId", start_value);
  napi_set_named_property(env, result, "platform", platform_value);
  napi_set_named_property(env, result, "namespace", namespace_value);
  return result;
}

#include "process_table_darwin.h"
#include "service_host_darwin.h"

static napi_value initialize(napi_env env, napi_value exports) {
  const napi_property_descriptor methods[] = {
      {"processIdentity", NULL, process_identity, NULL, NULL, NULL, napi_default, NULL},
      {"openDirectoryAt", NULL, open_directory_at, NULL, NULL, NULL, napi_default, NULL},
      {"reopenDirectory", NULL, reopen_directory, NULL, NULL, NULL, napi_default, NULL},
      {"changeDirectory", NULL, change_directory, NULL, NULL, NULL, napi_default, NULL},
      {"openFileAt", NULL, open_file_at, NULL, NULL, NULL, napi_default, NULL},
      {"createFileAt", NULL, create_file_at, NULL, NULL, NULL, napi_default, NULL},
      {"createDirectoryAt", NULL, create_directory_at, NULL, NULL, NULL, napi_default, NULL},
      {"statAt", NULL, stat_at, NULL, NULL, NULL, napi_default, NULL},
      {"listAt", NULL, list_at, NULL, NULL, NULL, napi_default, NULL},
      {"renameAt", NULL, rename_at, NULL, NULL, NULL, napi_default, NULL},
      {"unlinkAt", NULL, unlink_at, NULL, NULL, NULL, napi_default, NULL},
      {"renameSwapAt", NULL, rename_swap_at, NULL, NULL, NULL, napi_default, NULL},
      {"responsiblePid", NULL, responsible_pid, NULL, NULL, NULL, napi_default, NULL},
      {"processPath", NULL, process_path, NULL, NULL, NULL, napi_default, NULL},
      {"processTable", NULL, process_table, NULL, NULL, NULL, napi_default, NULL},
      {"processState", NULL, process_state_of, NULL, NULL, NULL, napi_default, NULL},
  };
  napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods);
  return exports;
}

NAPI_MODULE(contained_files_darwin, initialize)
