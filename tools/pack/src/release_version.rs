use anyhow::{anyhow, Result};
use clap::ValueEnum;
use semver::Version;
use std::fmt;
use uuid::Uuid;

/// The channel a release is published to, named by the workflow that publishes it: stable by a tag, latest by main,
/// dev by the pointer dev
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, ValueEnum)]
pub enum ReleaseChannel {
    Stable,
    Latest,
    Dev,
}

impl ReleaseChannel {
    pub fn as_str(self) -> &'static str {
        match self {
            ReleaseChannel::Stable => "stable",
            ReleaseChannel::Latest => "latest",
            ReleaseChannel::Dev => "dev",
        }
    }
}

impl fmt::Display for ReleaseChannel {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// The channel of a version, the one rule of bazel/versioning.bzl: none is stable, the first prerelease identifier
/// latest is latest, any other prerelease is dev. 0.0.20 is stable, 0.0.21-latest.125.ged768a7d4 latest,
/// 0.0.21-dev.125.ged768a7d4 dev, and so is a release of a commit without its tag, 0.0.21-stable.3.gabc. The
/// prereleases before the channel was part of the version, 0.0.20-dev.125 of main, count as dev; none of them is
/// published anymore
pub fn channel_of(version: &Version) -> ReleaseChannel {
    if version.pre.is_empty() {
        ReleaseChannel::Stable
    } else if version.pre.as_str().split('.').next() == Some("latest") {
        ReleaseChannel::Latest
    } else {
        ReleaseChannel::Dev
    }
}

/// The version, id and channel of a release
pub struct ReleaseVersion {
    /// The semantic version the artifacts were built with
    pub version: Version,
    /// The release id, a UUID v5 of the version string
    pub id: Uuid,
    /// The release channel, the one of the version
    pub channel: ReleaseChannel,
}

const RELEASE_ID_NAMESPACE: Uuid = uuid::uuid!("444560d1-4268-44be-8016-b09f95eadbba");

pub fn build_release_version(version: Version) -> ReleaseVersion {
    let id = Uuid::new_v5(&RELEASE_ID_NAMESPACE, version.to_string().as_bytes());
    let channel = channel_of(&version);
    ReleaseVersion { version, id, channel }
}

/// Read the version of an electron-builder update manifest (latest-mac.yml)
pub fn read_manifest_version(manifest: &str) -> Result<Version> {
    let version = manifest
        .lines()
        .find_map(|line| line.strip_prefix("version: "))
        .ok_or_else(|| anyhow!("update manifest has no version"))?;
    Version::parse(version.trim()).map_err(|e| anyhow!("invalid version in update manifest: {}: {}", version, e))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn version(text: &str) -> Version {
        Version::parse(text).unwrap()
    }

    #[test]
    fn keeps_the_version_and_its_channel() {
        let release = build_release_version(version("1.2.4-latest.4.gabc"));
        assert_eq!(release.version.to_string(), "1.2.4-latest.4.gabc");
        assert_eq!(release.channel.to_string(), "latest");
    }

    #[test]
    fn the_channel_is_the_first_prerelease_identifier() {
        assert_eq!(channel_of(&version("1.2.3")), ReleaseChannel::Stable);
        assert_eq!(channel_of(&version("1.2.4-latest.4.gabc")), ReleaseChannel::Latest);
        assert_eq!(channel_of(&version("1.2.4-dev.4.gabc")), ReleaseChannel::Dev);
        // The prereleases of main before the channel was part of the version
        assert_eq!(channel_of(&version("1.2.4-dev.4")), ReleaseChannel::Dev);
        // Any other prerelease
        assert_eq!(channel_of(&version("1.2.4-stable.4.gabc")), ReleaseChannel::Dev);
        assert_eq!(ReleaseChannel::Dev.to_string(), "dev");
    }

    #[test]
    fn a_prerelease_sorts_after_the_tag_and_before_the_next_tag() {
        let prerelease = version("1.2.4-latest.4.gabc");
        assert!(prerelease > Version::new(1, 2, 3));
        assert!(prerelease < Version::new(1, 2, 4));
        // An app of main from before the channel was part of the version updates to the first one after
        assert!(prerelease > version("1.2.4-dev.4"));
    }

    #[test]
    fn the_release_id_only_depends_on_the_version() {
        let id = build_release_version(version("1.2.4-dev.4.gabc")).id;
        assert_eq!(build_release_version(version("1.2.4-dev.4.gabc")).id, id);
        assert_ne!(build_release_version(version("1.2.4-dev.4.gdef")).id, id);
    }

    #[test]
    fn reads_the_top_level_version_of_a_manifest() {
        let manifest =
            "version: 1.2.4-latest.4.gabc\nfiles:\n  - url: DashQL.zip\n    version: 9.9.9\npath: DashQL.zip\n";
        assert_eq!(read_manifest_version(manifest).unwrap(), version("1.2.4-latest.4.gabc"));
    }

    #[test]
    fn refuses_a_manifest_without_a_valid_version() {
        let error = read_manifest_version("path: DashQL.zip\n").unwrap_err();
        assert!(error.to_string().contains("has no version"), "{error}");
        let error = read_manifest_version("version: nightly\n").unwrap_err();
        assert!(error.to_string().contains("invalid version"), "{error}");
    }
}
