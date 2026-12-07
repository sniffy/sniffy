#!/usr/bin/env bash
set -euo pipefail
script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cat > "$work/mvn" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
for arg in "$@"; do
  case "$arg" in
    -Doutput=*) output=${arg#-Doutput=} ;;
  esac
done
cp "$FIXTURE" "$output"
SH
chmod +x "$work/mvn"
export PATH="$work:$PATH"
export FIXTURE="$work/pom.xml"
fixture() {
  printf '<projects xmlns="http://maven.apache.org/POM/4.0.0"><project><groupId>io.sniffy</groupId><artifactId>parent</artifactId><version>4.0.0-SNAPSHOT</version></project><project><groupId>io.sniffy</groupId><artifactId>child</artifactId><version>%s</version></project></projects>\n' "$1" > "$FIXTURE"
}
fixture 4.0.0-SNAPSHOT
bash "$script_dir/check-snapshot-versions.sh"
for version in 4.0.0 '' '-SNAPSHOT' '${revision}-SNAPSHOT'; do
  fixture "$version"
  if bash "$script_dir/check-snapshot-versions.sh"; then
    echo "Unexpected acceptance of version: $version" >&2
    exit 1
  fi
done
printf '<project><groupId>io.sniffy</groupId><artifactId>parent</artifactId><version>4.0.0-SNAPSHOT</version></project>\n' > "$FIXTURE"
if bash "$script_dir/check-snapshot-versions.sh"; then
  echo "Unexpected acceptance of incomplete reactor" >&2
  exit 1
fi
echo "Snapshot guard fixture tests passed"
