#!/usr/bin/env bash
# Evaluate the complete reactor under the exact deployment profiles before any upload.
set -euo pipefail
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
for profiles in ci ci,sonatype ci,github; do
  mvn -B -P "$profiles" org.apache.maven.plugins:maven-help-plugin:3.5.2:effective-pom -Doutput="$work/effective.xml"
  python3 - "$work/effective.xml" "$profiles" <<'PY'
import sys
import xml.etree.ElementTree as ET

root = ET.parse(sys.argv[1]).getroot()
for element in root.iter():
    element.tag = element.tag.rsplit("}", 1)[-1]
projects = root.findall("project") if root.tag == "projects" else []
if len(projects) < 2:
    sys.exit("Expected a complete multi-module reactor")
for project in projects:
    group = project.findtext("groupId", "")
    artifact = project.findtext("artifactId", "")
    version = project.findtext("version", "")
    if not group or not artifact or not version.endswith("-SNAPSHOT") or len(version) <= len("-SNAPSHOT") or "$" in version:
        sys.exit(f"Non-SNAPSHOT or unresolved reactor coordinate: {group}:{artifact}:{version}")
print(f"Verified {len(projects)} SNAPSHOT projects under {sys.argv[2]}")
PY
  rm -- "$work/effective.xml"
done
