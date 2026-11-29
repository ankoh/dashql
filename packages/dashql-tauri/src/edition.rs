//! The edition of the app: DashQL, or DashQL Dev, the app of the channel dev. dev is a pointer that can move to any
//! commit, so DashQL Dev follows its feed also to an older version (src/updates.rs). That is only safe on a storage of
//! its own: DashQL Dev is an app of its own, with its own bundle (`app.dashql.dev`, scripts/package_macos.sh and
//! package_ios.sh), its own port and with it its own origin and storage, its own data folder and its own scheme of deep
//! links. Both editions run side by side.
//!
//! The edition follows from the channel of the version in the bundle, the first prerelease identifier
//! (bazel/versioning.bzl): `0.0.21-dev.125.gabc1234` is DashQL Dev. The bare binary of Bazel has no bundle and is DashQL.

use std::sync::LazyLock;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Edition {
    Regular,
    Dev,
}

/// The edition of this launch, from the bundle
static CURRENT: LazyLock<Edition> = LazyLock::new(|| Edition::of_version(crate::system::bundle_version().as_deref()));

/// Is a version of the channel dev? Its first prerelease identifier is `dev`
pub fn is_dev_version(version: &str) -> bool {
    version.split_once('-').is_some_and(|(_, prerelease)| prerelease.split(['.', '+']).next() == Some("dev"))
}

impl Edition {
    /// The edition of the running app
    pub fn current() -> Edition {
        *CURRENT
    }

    /// The edition of a bundle with a version, None outside of a bundle
    pub fn of_version(version: Option<&str>) -> Edition {
        match version {
            Some(version) if is_dev_version(version) => Edition::Dev,
            _ => Edition::Regular,
        }
    }

    /// The port of the origin. It keys the storage of the edition, so it never changes
    pub fn port(self) -> u16 {
        match self {
            Edition::Regular => 47823,
            Edition::Dev => 47824,
        }
    }

    /// The name of the app, of its window and of its folder in the data folder of the user (`userData` of Electron)
    pub fn name(self) -> &'static str {
        match self {
            Edition::Regular => "DashQL",
            Edition::Dev => "DashQL Dev",
        }
    }

    /// The scheme of the deep links, `CFBundleURLSchemes` of scripts/package_macos.sh and package_ios.sh
    pub fn deep_link_scheme(self) -> &'static str {
        match self {
            Edition::Regular => "dashql",
            Edition::Dev => "dashql-dev",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_edition_of_a_version() {
        assert_eq!(Edition::of_version(None), Edition::Regular);
        assert_eq!(Edition::of_version(Some("0.0.20")), Edition::Regular);
        assert_eq!(Edition::of_version(Some("0.0.21-latest.125.gabc1234")), Edition::Regular);
        assert_eq!(Edition::of_version(Some("0.0.21-dev.125.gabc1234")), Edition::Dev);
        assert!(!is_dev_version("0.0.21-development.1"));
        assert!(!is_dev_version("0.0.21-latest.1.gdev"));
    }

    #[test]
    fn the_editions_run_side_by_side() {
        assert_eq!(Edition::Regular.port(), 47823);
        assert_ne!(Edition::Dev.port(), Edition::Regular.port());
        assert_ne!(Edition::Dev.name(), Edition::Regular.name());
        assert_ne!(Edition::Dev.deep_link_scheme(), Edition::Regular.deep_link_scheme());
        // The bare binary of the tests has no bundle
        assert_eq!(Edition::current(), Edition::Regular);
    }
}
