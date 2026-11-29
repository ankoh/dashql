//! The updates of the app, `updates` of the bridge (docs/wip/tauri_migration.md, phase 2), like
//! packages/dashql-native/src/updater.ts and update_feed.ts of Electron. `tauri-plugin-updater` reads the feed of a
//! channel, `https://get.dashql.app/channels/<channel>/macos/latest.json`, checks the minisign signature of the
//! `.app.tar.gz` and swaps the bundle of the app. The bundle is universal, the feed has one entry, `darwin-universal`. Only from Rust: no capability grants its commands to the page.
//!
//! - The channel of a version follows from it, its first prerelease identifier (bazel/versioning.bzl): `latest`, `dev`,
//!   none is `stable`. The page may switch between `latest` and `stable`.
//! - Never a downgrade, also not when the channel changes: the plugin installs only a version greater than the running
//!   one. A newer `latest` may have migrated the storage to a schema that an older `stable` can't read.
//! - `dev` is DashQL Dev (src/edition.rs), an app of its own on a storage of its own, and stays on its channel. Its feed
//!   follows the pointer dev, which can move to any commit: it installs whatever version the feed names, also an older
//!   one.
//! - `install` asks the page to write its changes, swaps the bundle and restarts. An update that was downloaded and not
//!   installed is installed when the app quits, as `autoInstallOnAppQuit` of Electron does.
//! - Without the public key of the releases, updates are disabled, as in the builds of Electron that aren't packaged.

use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::{AppHandle, Runtime};
use tauri_plugin_updater::{Update, UpdaterExt};

/// Where the feeds are
pub const FEED_BASE: &str = "https://get.dashql.app";

/// The public minisign key of the updates, `macos_update_signing.pub` of `sign_update generate` (signing/main.rs),
/// beside the secrets `MACOS_UPDATE_SIGNING_KEY` and `MACOS_UPDATE_SIGNING_SECRET` of CI (key id 5BC595B3E0B8F031). None
/// disables the updates
pub const MACOS_UPDATE_SIGNING_PUBLIC_KEY: Option<&str> = Some(
    "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDVCQzU5NUIzRTBCOEYwMzEKUldReDhMamdzNVhGVzVlVkhhOUY1VzkwdUV2cXU2UnJYd0k3ZnpJallXWjJyRVp6T2JKN0lUeDYK",
);

/// How often the page hears of a download in progress
const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UpdateChannel {
    Latest,
    Stable,
    Dev,
}

impl UpdateChannel {
    pub fn parse(value: &str) -> Result<UpdateChannel, String> {
        match value {
            "latest" => Ok(UpdateChannel::Latest),
            "stable" => Ok(UpdateChannel::Stable),
            "dev" => Ok(UpdateChannel::Dev),
            _ => Err("Rejected invalid update channel".into()),
        }
    }

    /// The channel of a version, its first prerelease identifier: dev is DashQL Dev, any other prerelease latest
    pub fn of_version(version: &str) -> UpdateChannel {
        if crate::edition::is_dev_version(version) {
            UpdateChannel::Dev
        } else if version.contains('-') {
            UpdateChannel::Latest
        } else {
            UpdateChannel::Stable
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            UpdateChannel::Latest => "latest",
            UpdateChannel::Stable => "stable",
            UpdateChannel::Dev => "dev",
        }
    }

    /// May an app of the channel `self` update from `channel`? DashQL and DashQL Dev are two apps, with two storages
    pub fn may_switch_to(self, channel: UpdateChannel) -> bool {
        (self == UpdateChannel::Dev) == (channel == UpdateChannel::Dev)
    }

    /// Does the app install the version of the feed whenever it differs from its own, also an older one? Only the
    /// pointer dev moves back, elsewhere an update is a greater version
    pub fn follows_the_feed(self) -> bool {
        self == UpdateChannel::Dev
    }
}

/// The entry of the universal bundle in a feed, for both architectures (scripts/package_macos.sh)
pub const FEED_TARGET: &str = "darwin-universal";

/// The feed of a channel, beside the folders of the architectures of Electron
pub fn feed_url(base: &str, channel: UpdateChannel) -> String {
    format!("{base}/channels/{}/macos/latest.json", channel.as_str())
}

/// What the page sees, `DashQLHostUpdateStatus` of packages/dashql-app/types/host.d.ts
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Status {
    Disabled,
    Checking { channel: UpdateChannel },
    UpToDate { channel: UpdateChannel, version: String },
    Available { channel: UpdateChannel, version: String },
    Downloading { channel: UpdateChannel, version: String, transferred: u64, total: u64 },
    Downloaded { channel: UpdateChannel, version: String },
    Error { channel: UpdateChannel, message: String },
}

impl Status {
    pub fn to_json(&self) -> Value {
        match self {
            Status::Disabled => json!({ "status": "disabled" }),
            Status::Checking { channel } => json!({ "status": "checking", "channel": channel.as_str() }),
            Status::UpToDate { channel, version } => {
                json!({ "status": "up-to-date", "channel": channel.as_str(), "version": version })
            }
            Status::Available { channel, version } => {
                json!({ "status": "available", "channel": channel.as_str(), "version": version })
            }
            Status::Downloading { channel, version, transferred, total } => json!({
                "status": "downloading",
                "channel": channel.as_str(),
                "version": version,
                "transferred": transferred,
                "total": total,
            }),
            Status::Downloaded { channel, version } => {
                json!({ "status": "downloaded", "channel": channel.as_str(), "version": version })
            }
            Status::Error { channel, message } => {
                json!({ "status": "error", "channel": channel.as_str(), "message": message })
            }
        }
    }
}

/// Where the updates come from and where they go. The tests point it at a feed and a bundle of their own
#[derive(Clone, Debug)]
pub struct Source {
    /// The base of the feeds, `FEED_BASE`
    pub feed_base: String,
    /// The public key that signed the updates
    pub pubkey: String,
    /// The executable whose bundle an update replaces, the running one if None
    pub executable: Option<PathBuf>,
}

impl Source {
    /// The source of the releases, None without their key
    pub fn release() -> Option<Source> {
        MACOS_UPDATE_SIGNING_PUBLIC_KEY.map(|pubkey| Source {
            feed_base: FEED_BASE.into(),
            pubkey: pubkey.into(),
            executable: None,
        })
    }
}

/// The configuration of the plugin, `plugins.updater` of tauri.conf.json, set at run time: the key is a constant of
/// the build, the feed comes per check. The feeds of the tests are plain HTTP
pub fn plugin_config(source: Option<&Source>, insecure: bool) -> Value {
    json!({
        "pubkey": source.map(|source| source.pubkey.as_str()).unwrap_or_default(),
        "endpoints": [],
        "dangerousInsecureTransportProtocol": insecure,
    })
}

/// Sends a status to the page
pub type StatusSender = Box<dyn Fn(Value) + Send>;

/// Did enough time pass to tell the page of the progress again?
struct Progress {
    last: Option<Instant>,
}

impl Progress {
    fn due(&mut self, now: Instant, done: bool) -> bool {
        let due = done || self.last.is_none_or(|last| now.duration_since(last) >= PROGRESS_INTERVAL);
        if due {
            self.last = Some(now);
        }
        due
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The updates of the app: one check or download at a time, the status, the update that was downloaded
pub struct Updates {
    source: Option<Source>,
    /// The version that runs
    current: String,
    /// The channel of the version that runs, the one a check reads
    installed: UpdateChannel,
    status: Mutex<Status>,
    sender: Mutex<Option<StatusSender>>,
    /// The update that the last check found, with its channel
    available: tokio::sync::Mutex<Option<(UpdateChannel, Update)>>,
    /// The update that was downloaded, with its bytes
    downloaded: Mutex<Option<(Update, Vec<u8>)>>,
}

impl Updates {
    pub fn new(source: Option<Source>, current: &str) -> Updates {
        Updates {
            source,
            current: current.to_string(),
            installed: UpdateChannel::of_version(current),
            status: Mutex::new(Status::Disabled),
            sender: Mutex::new(None),
            available: tokio::sync::Mutex::new(None),
            downloaded: Mutex::new(None),
        }
    }

    pub fn enabled(&self) -> bool {
        self.source.is_some()
    }

    /// The page listens for the status, a reload of the page attaches anew
    pub fn attach(&self, sender: StatusSender) {
        *lock(&self.sender) = Some(sender);
    }

    pub fn status(&self) -> Status {
        lock(&self.status).clone()
    }

    fn publish(&self, status: Status) -> Status {
        *lock(&self.status) = status.clone();
        if let Some(send) = lock(&self.sender).as_ref() {
            send(json!({ "type": "updateStatus", "status": status.to_json() }));
        }
        status
    }

    /// Look for an update on the channel of the running version, as Electron's updater does
    pub async fn check<R: Runtime>(&self, app: &AppHandle<R>) -> Status {
        let Some(source) = &self.source else { return self.publish(Status::Disabled) };
        let mut available = self.available.lock().await;
        self.check_locked(app, source, self.installed, &mut available).await
    }

    async fn check_locked<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        source: &Source,
        channel: UpdateChannel,
        available: &mut Option<(UpdateChannel, Update)>,
    ) -> Status {
        self.publish(Status::Checking { channel });
        match find(app, source, channel).await {
            Ok(Some(update)) => {
                let version = update.version.clone();
                let downloaded = lock(&self.downloaded).as_ref().is_some_and(|(done, _)| done.version == version);
                *available = Some((channel, update));
                if downloaded {
                    self.publish(Status::Downloaded { channel, version })
                } else {
                    self.publish(Status::Available { channel, version })
                }
            }
            Ok(None) => {
                *available = None;
                self.publish(Status::UpToDate { channel, version: self.current.clone() })
            }
            Err(message) => self.publish(Status::Error { channel, message }),
        }
    }

    /// Download the update of a channel, checking first if the last check was for another one or a download failed
    pub async fn download<R: Runtime>(&self, app: &AppHandle<R>, channel: UpdateChannel) -> Result<(), String> {
        let source = self.source.as_ref().ok_or("Updates are unavailable")?;
        if !self.installed.may_switch_to(channel) {
            return Err(format!(
                "Rejected the channel {} in the channel {}",
                channel.as_str(),
                self.installed.as_str()
            ));
        }
        let mut available = self.available.lock().await;
        if available.as_ref().is_none_or(|(found, _)| *found != channel) {
            self.check_locked(app, source, channel, &mut available).await;
        }
        let Some((_, update)) = available.clone() else {
            return Err(format!("No {} update is available", channel.as_str()));
        };
        let version = update.version.clone();
        let (mut transferred, mut progress) = (0u64, Progress { last: None });
        let downloaded = update
            .download(
                |chunk, total| {
                    transferred += chunk as u64;
                    let total = total.unwrap_or(0);
                    if progress.due(Instant::now(), total > 0 && transferred >= total) {
                        self.publish(Status::Downloading { channel, version: version.clone(), transferred, total });
                    }
                },
                || {},
            )
            .await;
        match downloaded {
            Ok(bytes) => {
                *lock(&self.downloaded) = Some((update, bytes));
                self.publish(Status::Downloaded { channel, version });
                Ok(())
            }
            Err(error) => {
                // The next download reads the feed again, its update may have been fixed since
                *available = None;
                let message = error.to_string();
                self.publish(Status::Error { channel, message: message.clone() });
                Err(message)
            }
        }
    }

    /// Swap the bundle of the app for the update that was downloaded, true if there was one. It installs once. Blocks;
    /// never on the main thread, the plugin may ask it for the password of an administrator
    pub fn install_downloaded(&self) -> Result<bool, String> {
        if !matches!(self.status(), Status::Downloaded { .. }) {
            return Ok(false);
        }
        let mut downloaded = lock(&self.downloaded);
        let Some((update, bytes)) = downloaded.as_ref() else { return Ok(false) };
        update.install(bytes).map_err(|e| e.to_string())?;
        *downloaded = None;
        Ok(true)
    }

    /// Does the app restart after an install? Not in the tests, which install into a bundle of their own
    pub fn restarts(&self) -> bool {
        self.source.as_ref().is_some_and(|source| source.executable.is_none())
    }
}

/// The update of a channel: a newer version, or in the channel dev any other version
async fn find<R: Runtime>(
    app: &AppHandle<R>,
    source: &Source,
    channel: UpdateChannel,
) -> Result<Option<Update>, String> {
    let url = feed_url(&source.feed_base, channel);
    let url = url.parse().map_err(|e| format!("invalid update feed {url}: {e}"))?;
    let mut builder = app
        .updater_builder()
        .pubkey(source.pubkey.clone())
        .target(FEED_TARGET)
        .endpoints(vec![url])
        .map_err(|e| e.to_string())?;
    if let Some(executable) = &source.executable {
        builder = builder.executable_path(executable);
    }
    if channel.follows_the_feed() {
        builder = builder.version_comparator(|current, release| release.version != current);
    }
    builder.build().map_err(|e| e.to_string())?.check().await.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_channel_of_a_version() {
        assert_eq!(UpdateChannel::of_version("0.0.27500-latest.3.gabc1234"), UpdateChannel::Latest);
        assert_eq!(UpdateChannel::of_version("0.0.27500-dev.3.gabc1234"), UpdateChannel::Dev);
        assert_eq!(UpdateChannel::of_version("1.2.3"), UpdateChannel::Stable);
        assert_eq!(UpdateChannel::parse("latest"), Ok(UpdateChannel::Latest));
        assert_eq!(UpdateChannel::parse("stable"), Ok(UpdateChannel::Stable));
        assert_eq!(UpdateChannel::parse("dev"), Ok(UpdateChannel::Dev));
        assert_eq!(UpdateChannel::parse("beta"), Err("Rejected invalid update channel".into()));
    }

    #[test]
    fn dashql_dev_stays_on_its_channel_and_follows_its_feed() {
        let (latest, stable, dev) = (UpdateChannel::Latest, UpdateChannel::Stable, UpdateChannel::Dev);
        assert!(latest.may_switch_to(stable) && stable.may_switch_to(latest));
        assert!(dev.may_switch_to(dev));
        assert!(!dev.may_switch_to(latest) && !dev.may_switch_to(stable));
        assert!(!latest.may_switch_to(dev) && !stable.may_switch_to(dev));
        assert!(dev.follows_the_feed());
        assert!(!latest.follows_the_feed() && !stable.follows_the_feed());
        assert_eq!(feed_url(FEED_BASE, dev), "https://get.dashql.app/channels/dev/macos/latest.json");
    }

    #[test]
    fn the_feed_of_a_channel() {
        assert_eq!(
            feed_url(FEED_BASE, UpdateChannel::Stable),
            "https://get.dashql.app/channels/stable/macos/latest.json"
        );
        assert_eq!(
            feed_url("http://127.0.0.1:9", UpdateChannel::Latest),
            "http://127.0.0.1:9/channels/latest/macos/latest.json"
        );
    }

    #[test]
    fn the_status_for_the_page() {
        assert_eq!(Status::Disabled.to_json(), json!({ "status": "disabled" }));
        let downloading = Status::Downloading {
            channel: UpdateChannel::Latest,
            version: "1.0.0-dev.1".into(),
            transferred: 5,
            total: 10,
        };
        assert_eq!(
            downloading.to_json(),
            json!({ "status": "downloading", "channel": "latest", "version": "1.0.0-dev.1", "transferred": 5, "total": 10 })
        );
        let error = Status::Error { channel: UpdateChannel::Stable, message: "offline".into() };
        assert_eq!(error.to_json(), json!({ "status": "error", "channel": "stable", "message": "offline" }));
        let current = Status::UpToDate { channel: UpdateChannel::Stable, version: "1.0.0".into() };
        assert_eq!(current.to_json()["status"], "up-to-date");
    }

    #[test]
    fn progress_now_and_then_and_at_the_end() {
        let mut progress = Progress { last: None };
        let start = Instant::now();
        assert!(progress.due(start, false));
        assert!(!progress.due(start + Duration::from_millis(50), false));
        assert!(progress.due(start + Duration::from_millis(60), true));
        assert!(!progress.due(start + Duration::from_millis(100), false));
        assert!(progress.due(start + Duration::from_millis(160), false));
    }

    #[test]
    fn the_releases_have_their_key_without_a_source_updates_are_disabled() {
        let release = Source::release().expect("the releases have a key");
        assert_eq!(release.feed_base, FEED_BASE);
        assert!(Updates::new(Some(release), "1.0.0").enabled());
        let updates = Updates::new(None, "1.0.0");
        assert!(!updates.enabled());
        assert_eq!(updates.status(), Status::Disabled);
        assert_eq!(updates.install_downloaded(), Ok(false));
        assert_eq!(plugin_config(None, false)["pubkey"], "");
    }
}
