# Manually approved Maven SNAPSHOT publishing

The workflow **Publish Maven SNAPSHOT** is separate from stable releases. It only accepts a manual dispatch by `bedrin` on protected `develop` in `sniffy/sniffy`. Pushes, PRs, tags and scheduled jobs do not publish snapshots. Stable releases continue using the tag-only `maven-release` environment unchanged.

## Owner setup before enabling publication

1. Confirm `develop` has active branch protection/rulesets requiring reviewed pull requests and CI, blocking force pushes and restricting deletion. Only trusted human maintainers may merge changes to publishing workflows, scripts and POMs. Keep agent identities out of administrative and bypass roles. A protected ref is checked by the workflow but does not itself prove the quality of branch protection.
2. In [Central Portal namespaces](https://central.sonatype.com/publishing/namespaces), enable snapshots for `io.sniffy`. See [Sonatype's snapshot documentation](https://central.sonatype.org/publish/publish-portal-snapshots/). The existing Central Publishing Maven Plugin 0.7.0 supports snapshots.
3. In [Settings → Environments](https://github.com/sniffy/sniffy/settings/environments), create `maven-snapshot` before merging the workflow. Set required reviewers to `bedrin`, leave Prevent self-review disabled for the sole human maintainer, and disable administrator bypass. Choose Selected branches and tags and add a Branch rule for exactly `develop`; no tag rules. Do not change `maven-release`. If protection cannot be enforced, do not add credentials.
4. In the new environment, add the following four **environment secrets only** using the owner's credential store. Do not create repository or organization fallbacks with these names. Keep the release environment secrets unchanged.

   | Name | Value |
   | --- | --- |
   | `MAVEN_SNAPSHOT_SIGNING_KEY` | Complete ASCII-armored private GPG key |
   | `MAVEN_SNAPSHOT_PASSPHRASE` | GPG key passphrase |
   | `MAVEN_SNAPSHOT_CENTRAL_USERNAME` | Central Portal token username |
   | `MAVEN_SNAPSHOT_CENTRAL_PASSWORD` | Central Portal token password |

   Prefer a separately managed token/key where practical; reusing the existing release credentials is convenient for testing but shares their compromise scope. GitHub cannot read back existing secret values; provision from the owner backup. GitHub Packages uses the workflow's ephemeral token, not a PAT.

5. Under Environment variables, add `MAVEN_SNAPSHOT_SIGNING_FINGERPRINT` with the full uppercase 40-hex primary GPG fingerprint (no spaces). This is public metadata, not a secret. Obtain it with `gpg --list-secret-keys --fingerprint` and independently confirm it is the intended signing identity. The current RSA key format is supported.
6. Verify all protection rules, secret names and the fingerprint, review and merge the workflow PR. Do not allow agents to approve deployments. Default repository workflow permissions should remain read-only.

## First test: verify-only

Open [Publish Maven SNAPSHOT](https://github.com/sniffy/sniffy/actions/workflows/snapshot-deploy.yml), choose Run workflow, branch `develop`, mode `verify-only` (default). Use the human account `bedrin`.

The read-only preflight checks all effective reactor versions with the ci, sonatype and github profiles and runs Maven verification with signing disabled. It must succeed before the protected signing job becomes eligible. Inspect the event SHA, actor, mode and preflight result, then choose Review deployments → maven-snapshot → Approve and deploy.

The job checks out that exact SHA, checks version eligibility again, imports the key and checks its fingerprint, signs a harmless test file, builds/signs/installs artifacts in a temporary local Maven repository and verifies installed JAR/POM signatures against the expected signing key. It neither runs Maven deploy nor requests packages:write. No credentials should appear in logs. Reject or cancel unexpected runs.

## Second test: publish-snapshot

After verify-only succeeds, start a new run with `publish-snapshot`. Inspect the new SHA and results and approve separately. Every effective reactor version must end in `-SNAPSHOT`; no stable releases are allowed. The publish job requests packages:write only after the preflight and environment approval, publishes to Sonatype first, then GitHub Packages. The current root version at implementation time is 4.0.0-SNAPSHOT.

Check the artifacts in [Central's snapshot repository](https://central.sonatype.com/repository/maven-snapshots/io/sniffy/) and [GitHub Packages](https://github.com/orgs/sniffy/packages). Retrieve timestamped artifacts and their detached signatures and verify with the public key in an independent keyring (for example `gpg --verify artifact.jar.asc artifact.jar`). Compare the full signing fingerprint. Consumers can use `https://central.sonatype.com/repository/maven-snapshots/` as a Maven repository with snapshots enabled and releases disabled.

Central snapshots are mutable and retained for approximately 90 days; they do not receive full stable-release validation. This test is not a substitute for verifying the separate stable-release environment, its approval rules or Central's stable release validation.

If one registry succeeds and the other fails, inspect both before dispatching again; a retry may publish another timestamped snapshot. Do not blindly retry after an uncertain upload. Cancel the run and freeze publication if credentials or workflow integrity are suspect.

## Local guard tests

Run `bash .github/scripts/test-snapshot-versions.sh` (no Maven or credentials needed; uses a fake Maven command and XML fixtures). On a trusted checkout with JDK 17, the Maven version selected by the project wrapper on PATH and Python 3, run `bash .github/scripts/check-snapshot-versions.sh` to evaluate actual reactor versions. Neither command uploads artifacts.
