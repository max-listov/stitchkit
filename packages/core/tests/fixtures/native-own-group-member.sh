#!/bin/bash
# Starts a member in a process group of its own, as a compiler driver starts its workers.
#   $1 runtime  $2 member script  $3 pid file  $4 what the leader does next
set -m
case "$4" in
  orphan) ("$1" "$2" "$3" >/dev/null 2>&1 & ) ;;
  *) "$1" "$2" "$3" >/dev/null 2>&1 & ;;
esac
while :; do sleep 1; done
