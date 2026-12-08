#!/usr/bin/env bash
# Run from the checkout root. Uses only fabricated events and the production predicate.
set -euo pipefail

check() {
  local expected=$1 event=$2 ref=$3 protected=$4 tag=$5 draft=$6 prerelease=$7
  local action=${8:-created} repository=${9:-sniffy/sniffy} actual
  local type=branch
  [[ $ref == refs/tags/* ]] && type=tag
  actual=$(jq -n --arg action "$action" --arg tag "$tag" --argjson draft "$draft" \
    --argjson prerelease "$prerelease" \
    '{ $action, release: {tag_name: $tag, $draft, $prerelease} }' |
    env -i PATH="$PATH" GITHUB_REPOSITORY="$repository" GITHUB_EVENT_NAME="$event" \
      GITHUB_REF="$ref" GITHUB_REF_TYPE="$type" GITHUB_REF_PROTECTED="$protected" \
      jq -f .github/scripts/maven-release-eligible.jq)
  if [[ $actual != "$expected" ]]; then
    echo "Unexpected eligibility for $event $action $ref ($repository): $actual" >&2
    return 1
  fi
}

check true  release refs/tags/v3.1.14 true v3.1.14 false false
check false push refs/heads/develop true v3.1.14 false false
check false push refs/tags/v3.1.14 true v3.1.14 false false
check false pull_request refs/pull/123/merge false v3.1.14 false false
check false workflow_dispatch refs/heads/develop true v3.1.14 false false
check false workflow_dispatch refs/tags/v3.1.14 true v3.1.14 false false
check false release refs/tags/v3.1.14 false v3.1.14 false false
check false release refs/tags/v3.1.14 true v3.1.14 true false
check false release refs/tags/v3.1.14 true v3.1.14 false true
check false release refs/tags/v3.1.14 true v3.1.15 false false
check false release refs/tags/v3.1.14 true v3.1.14 false false edited
check false release refs/tags/v3.1.14 true v3.1.14 false false created other/sniffy
for tag in 3.1.5 v3.1.14-rc.1 v3.1 v3.1.014 v3.1.14/next; do
  check false release "refs/tags/$tag" true "$tag" false false
done
echo 'Release eligibility cases passed'
