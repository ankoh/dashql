export function architectureName(arch: string): "arm64" | "x64" {
    if (arch === "arm64" || arch === "x64") return arch;
    throw new Error(`Unsupported update architecture: ${arch}`);
}

export type UpdateChannel = "latest" | "stable";

/// The channel of a version: prereleases are latest builds
export function channelOf(version: string): UpdateChannel {
    return version.includes("-") ? "latest" : "stable";
}

export function updateFeedUrlForChannel(channel: UpdateChannel, arch: string): string {
    return `https://get.dashql.app/channels/${channel}/macos/${architectureName(arch)}`;
}

/// The manifest of a feed that hands off to the Tauri app, beside latest-mac.yml (docs/wip/tauri_migration.md, phase 3)
export const HANDOFF_MANIFEST = "handoff-mac.yml";
