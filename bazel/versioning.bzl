"""Repository rule that writes the version of DashQL from git describe into version.env."""

# The output of `git describe --tags --long` that CI determines once per workflow run and gives every job, so that all
# jobs of a run build the same version, even when a tag arrives while it runs (see .github/workflows/build_trusted.yml)
DESCRIBE_ENV = "DASHQL_GIT_DESCRIBE"

# The channel that the run publishes to (latest, dev or stable), the npm dist-tag and the desktop channel, which CI gives
# every job of a publishing run. main, dev and a tag can build the same commit, and their builds must not share a
# version: npm publishes a version once, with the dist-tag of the first run, trusted publishing cannot move a dist-tag
# afterwards, and the desktop releases of a version share the folder releases/<version>/ of get.dashql.app.
NPM_TAG_ENV = "DASHQL_NPM_TAG"

def _dashql_app_version_repository_impl(repository_ctx):
    repo_root = str(repository_ctx.path(Label("//:MODULE.bazel")).dirname)

    # Watch git state so Bazel re-evaluates this rule when HEAD or tags change.
    git_dir = repository_ctx.path(repo_root + "/.git")
    repository_ctx.watch(git_dir.get_child("HEAD"))
    packed_refs = git_dir.get_child("packed-refs")
    if packed_refs.exists:
        repository_ctx.watch(packed_refs)

    # getenv makes the repository rule run again when the variable changes
    describe = (repository_ctx.getenv(DESCRIBE_ENV) or "").strip()
    if describe == "":
        describe_result = repository_ctx.execute(
            ["git", "describe", "--tags", "--long"],
            working_directory = repo_root,
            timeout = 5,
        )
        if describe_result.return_code == 0:
            describe = describe_result.stdout.strip()

    # <tag>-<commits since the tag>-g<commit>, the tag is v<major>.<minor>.<patch>
    major, minor, patch = 0, 0, 0
    dev = 0
    commit = "unknown"
    if describe != "":
        parts = describe.rsplit("-", 2)
        digits = parts[0].lstrip("v").split(".")
        if len(digits) >= 3:
            major = int(digits[0])
            minor = int(digits[1])
            patch = int(digits[2])
        if len(parts) >= 2:
            dev = int(parts[1])
        if len(parts) >= 3:
            commit = parts[2].lstrip("g")

    # The one version of a build, of the packages on npm and of the desktop apps. A build of a tagged commit for a
    # release (dist-tag stable) or not published is the version of the tag. Any other build is a prerelease of the next
    # patch named after its channel, with the commit, since the same number of commits since the tag can belong to
    # another commit on the pointer dev: 0.0.20-latest.125.ged768a7d4 (main), 0.0.20-dev.125.ged768a7d4 (dev, and a
    # build that isn't published).
    npm_tag = (repository_ctx.getenv(NPM_TAG_ENV) or "").strip()
    if commit == "unknown":
        version = "0.0.1"
    elif dev == 0 and npm_tag in ("", "stable"):
        version = "{}.{}.{}".format(major, minor, patch)
    else:
        version = "{}.{}.{}-{}.{}.g{}".format(major, minor, patch + 1, npm_tag or "dev", dev, commit)

    # The channel of a version, the one rule of every reader of a version (tools/pack/src/release_version.rs,
    # packages/dashql-tauri/src/edition.rs, web_version_check.tsx of the app, the dist-tag of publish.yml): none is
    # stable, the first prerelease identifier latest is latest, any other prerelease is dev. dev is the channel of the
    # builds that aren't releases, its app has a storage of its own and the apps of stable and latest never see it, so
    # an unknown prerelease reaches no user of DashQL: a release of a commit without its tag, 0.0.21-stable.3.gabc, is
    # dev, and //tools/pack refuses to publish it to stable.
    prerelease = version.partition("-")[2]
    if prerelease == "":
        channel = "stable"
    elif prerelease.split(".")[0] == "latest":
        channel = "latest"
    else:
        channel = "dev"

    # KEY=VALUE pairs that the genrules and the package scripts read with awk
    repository_ctx.file("version.env", """DASHQL_VERSION_CHANNEL={channel}
DASHQL_VERSION_COMMIT={commit}
DASHQL_VERSION_TEXT={version}
""".format(channel = channel, commit = commit, version = version))

    repository_ctx.file("BUILD.bazel", """
package(default_visibility = ["//visibility:public"])
exports_files(["version.env"])
""")

dashql_app_version_repository = repository_rule(
    implementation = _dashql_app_version_repository_impl,
    doc = "Generates version.env (KEY=VALUE) from git describe for the genrules of the packages.",
    local = True,
)
