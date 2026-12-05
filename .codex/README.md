# Codex Cloud environment

Use [setup.sh](cloud/setup.sh) to prepare the Cloud environment and
[maintenance.sh](cloud/maintenance.sh) to refresh it. The setup uses
[warm-maven-cache.sh](cloud/warm-maven-cache.sh) for Maven dependencies.

Source [use-jdk.sh](cloud/use-jdk.sh) with the required JDK version, for example
`source .codex/cloud/use-jdk.sh 8`. See [Cloud troubleshooting](../docs/codex-cloud-troubleshooting.md)
for Maven cache and JDK setup diagnostics.
