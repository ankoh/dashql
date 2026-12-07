"""Macros for snapshot subfolder BUILD files."""

load("@rules_shell//shell:sh_binary.bzl", "sh_binary")

def snapshot_library():
    """Defines :files (the templates and snapshot files of the category) and :update."""
    native.filegroup(
        name = "files",
        srcs = native.glob(["*.yaml"]),
        visibility = ["//visibility:public"],
    )
    snapshot_update()

def snapshot_update():
    """Defines :update, which runs the snapshotter for the categories in the directory of the package."""

    # The snapshotter uses the snapshot categories of the (testonly) test library
    sh_binary(
        name = "update",
        testonly = True,
        srcs = ["//packages/dashql-snapshots:run_snapshotter.sh"],
        args = [
            "$(rootpath //packages/dashql-snapshots:snapshotter)",
            native.package_name().removeprefix("tests/snapshots").removeprefix("/"),
        ],
        data = ["//packages/dashql-snapshots:snapshotter"],
    )
