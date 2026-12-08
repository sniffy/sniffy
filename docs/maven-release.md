# Maven release approval and credential migration

**Owner prerequisite before merge.** Freeze Maven publishing and release-tag creation while migrating. Cancel queued legacy publishing jobs and identify any in-flight or partially published versions at both registries. The repository or organization owner performs the following setup.

1. Inventory workflows, reusable workflows, organization secret grants and external release consumers by **name**. In this checkout only the publishing job in `.github/workflows/deploy.yml` consumes the four legacy secrets. The Sonatype profile uses the `central` server with `MAVEN_USERNAME` and `MAVEN_PASSWORD`; the GPG import uses the key and passphrase. The `github` Maven profile uses the built-in job-scoped `github.token` as `GITHUB_TOKEN` with the GitHub actor. It requires no PAT. Keep Codecov configuration separate.
2. Protect `develop` and create tag rulesets for `v*`: allow only designated human release maintainers to create tags and restrict update/deletion. Exclude agents and bypass identities. Set the repository default workflow token to read-only. Review who can modify workflows, environments and rulesets; restrict those rights separately.
3. Create the GitHub Environment **maven-release** before merging. Choose **Selected branches and tags**, add a **tag** rule `v*.*.*` and no branch rules. The workflow further restricts the name to three decimal components. Set **Required reviewers** to the single human account `bedrin`. Leave **Prevent self-review** disabled and disable administrator bypass of protection rules. This requires an explicit human approval even when `bedrin` created the release. The same person performs both actions. If a second eligible human maintainer joins, add that reviewer and enable **Prevent self-review** to enforce separation of duties. Keep agents, bots and automation accounts off the reviewer list. If the plan, ruleset or organization policy cannot enforce these protections, stop before granting credentials.
4. Using the owner’s credential store, preferably rotate the Central token and provision the signing key according to the [GPG signing key setup and recovery guide](gpg-release-signing.md). Store these **only as environment secrets**:

   | Previous repository secret | New environment secret         |
   | -------------------------- | ------------------------------ |
   | CENTRAL_USERNAME           | MAVEN_RELEASE_CENTRAL_USERNAME |
   | CENTRAL_PASSWORD           | MAVEN_RELEASE_CENTRAL_PASSWORD |
   | SIGNING_KEY                | MAVEN_RELEASE_SIGNING_KEY      |
   | PASSPHRASE                 | MAVEN_RELEASE_PASSPHRASE       |

   Confirm that none of the new names exist at repository level or as organization secrets accessible to this repository. GitHub can otherwise fall back to those values. Check names only. GitHub cannot export an existing secret value for migration. Use an approved original or replacement from the owner; never print a value.

5. Under the freeze, remove the four old repository secrets and applicable organization grants after migrating legitimate consumers. Revoke superseded Central credentials and handle key retirement with the signing owner. Removing legacy access **before** merge makes an old workflow fail closed for Central signing/publication. The built-in package token has a separate permission path: keep legacy jobs canceled, the default token read-only, and never rerun releases using the old workflow. Before merging, `bedrin` verifies the reviewer, self-review setting, bypass setting and tag-only rule against step 3.
6. Review normal PR and develop validation. For an eligible develop push, **Build and deploy** should validate with **release-ref** and **deploy** skipped. Ordinary PRs run **Check Pull Request**; manual dispatch validates only. Exercise the synthetic event matrix with `bash .github/scripts/test-maven-release.sh`. Inspect the workflow diff for the environment, package-write boundary, CodeQL permission, checkout SHA and required matrix jobs. These checks cannot validate GitHub's live approval enforcement.

## Performing a real release

Use this path only for an explicitly approved release. Verify the intended commit is on reviewed `develop`, contains the protected workflow, has the intended non-SNAPSHOT POM versions, and is ready for both registries. Create an immutable protected tag such as `v3.1.14` for the matching version and **directly create a published, non-draft, non-prerelease GitHub release** for it. Recent releases use this convention. Historical unprefixed tags, prereleases, snapshots, draft promotions and manual dispatch are outside this path. In particular, ordinary develop pushes stop publishing snapshots. For separately approved manual snapshot publication and signing checks, see [Maven SNAPSHOT publishing](maven-snapshot.md).

The read-only release preflight checks the created event, tag protection, matching ref, tag commit and develop ancestry. After the existing validation matrix and CodeQL succeed, the publishing job must wait for `bedrin` to select **Review deployments → maven-release** and approve the deployment manually. Before approving, confirm the release URL, tag ruleset, immutable SHA, POM versions, registry state and validation results. Reject on any mismatch. The publishing job checks out the event SHA and publishes to Central first, then GitHub Packages. Verify signatures and the exact coordinates at both registries.

For a transient failure **before any upload**, a maintainer may rerun failed jobs on the original eligible release event and SHA after confirming the tag has not moved and the human environment approval is enforced again. A manual workflow dispatch cannot publish. After any partial upload or uncertain registry response, stop and reconcile both registries with the release owner before retrying; immutable artifacts may already exist. Do not move or recreate a tag to obtain a new run.

## Rollback

Reject or cancel pending deployments and freeze release creation. If a credential may be compromised, revoke it at its issuer and rotate it inside the protected environment. Inspect both registries and record the affected versions. Revert or repair the workflow through review with publishing disabled until the protections are verified again. Keep the old repository secrets absent and the default token read-only. Restoring a workflow file does not undo a published artifact.

GitHub references: [deployment environments and approval rules](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments) and [release event behavior](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#release).
