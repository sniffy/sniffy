# Evaluated in the read-only preflight using GitHub's event file and runner context.
env.GITHUB_REPOSITORY == "sniffy/sniffy" and
env.GITHUB_EVENT_NAME == "release" and .action == "created" and
.release.draft == false and .release.prerelease == false and
env.GITHUB_REF_TYPE == "tag" and env.GITHUB_REF_PROTECTED == "true" and
(.release.tag_name | type == "string" and test("^v(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\z")) and
env.GITHUB_REF == ("refs/tags/" + .release.tag_name)
