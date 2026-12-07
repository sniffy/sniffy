#!/usr/bin/env bash
set -euo pipefail

size() {
  if [[ -d "$1" ]]; then
    du -sk "$1" | awk '{ print $1 }'
  else
    echo 0
  fi
}

{
  echo '### Maven cache size on disk'
  echo '| Cache | KiB |'
  echo '| --- | ---: |'
  echo "| Maven distribution | $(size "$HOME/.m2/wrapper/dists") |"
  echo "| Dependencies (local repository) | $(size "$HOME/.m2/repository") |"
} >> "$GITHUB_STEP_SUMMARY"
