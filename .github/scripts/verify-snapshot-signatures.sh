#!/usr/bin/env bash
set -euo pipefail
repo=${1:?Local io/sniffy repository path required}
: "${EXPECTED_FINGERPRINT:?Expected signing fingerprint required}"
test -d "$repo"
count=0
jars=0
poms=0
while IFS= read -r -d '' signature; do
  artifact=${signature%.asc}
  test -f "$artifact"
  status=$(gpg --batch --status-fd 1 --verify "$signature" "$artifact")
  # VALIDSIG includes both the signing key fingerprint and (when applicable) its primary fingerprint.
  awk -v expected="$EXPECTED_FINGERPRINT" '$1=="[GNUPG:]" && $2=="VALIDSIG" && ($3==expected || $NF==expected) { found=1 } END { exit !found }' <<< "$status"
  count=$((count + 1))
  case "$artifact" in
    *.jar) jars=$((jars + 1)) ;;
    *.pom) poms=$((poms + 1)) ;;
  esac
done < <(find "$repo" -type f -path '*-SNAPSHOT/*' -name '*.asc' -print0)
test "$jars" -gt 0
test "$poms" -gt 0
echo "Verified $count installed SNAPSHOT signatures ($jars JARs, $poms POMs)"
