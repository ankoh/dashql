export function architectureName(arch: string): "arm64" | "x64" {
    if (arch === "arm64" || arch === "x64") return arch;
    throw new Error(`Unsupported update architecture: ${arch}`);
}

export type UpdateChannel = "latest" | "stable";

/// The feed of a version. Its channel (bazel/versioning.bzl) is stable without a prerelease, else latest or dev, and the
/// Electron app has no channel dev: a build of dev is DashQL with the storage of DashQL and follows latest
export function channelOf(version: string): UpdateChannel {
    return version.includes("-") ? "latest" : "stable";
}

export function updateFeedUrlForChannel(channel: UpdateChannel, arch: string): string {
    return `https://get.dashql.app/channels/${channel}/macos/${architectureName(arch)}`;
}

/// The manifest of a feed that hands off to the Tauri app, beside latest-mac.yml (docs/wip/tauri_migration.md, phase 3)
export const HANDOFF_MANIFEST = "handoff-mac.yml";
