use crate::{
    git_info::collect_git_info,
    release::{ElectronArtifacts, Release, ReleaseArgs, TauriArtifacts},
    release_version::{build_release_version, channel_of, read_manifest_version, ReleaseChannel},
    remote_access::{Env, RemoteAccess},
};

use anyhow::{anyhow, Result};
use clap::Parser;
use semver::Version;
use std::path::PathBuf;

/// Publish the macOS artifacts of a release to R2: Electron and the Tauri host beside it (stable), or the Tauri host
/// only, with the handoff from Electron (latest) or without (dev)
#[derive(Parser, Debug)]
pub struct PublishArgs {
    /// Build the release without uploading anything to R2
    #[arg(long, required = false, default_value = "false")]
    dry_run: bool,
    /// The release channel to move to this release
    #[arg(long, value_enum, required = true)]
    channel: ReleaseChannel,
    /// The git repository of the released commit
    #[arg(long, required = true)]
    source_dir: PathBuf,

    // The artifacts of Electron, all of them or none: a release with the handoff or of the channel dev has none
    /// The arm64 macOS DMG
    #[arg(long)]
    macos_arm64_dmg_path: Option<PathBuf>,
    /// The arm64 macOS ZIP used for auto updates
    #[arg(long)]
    macos_arm64_zip_path: Option<PathBuf>,
    /// The blockmap of the arm64 macOS ZIP
    #[arg(long)]
    macos_arm64_zip_blockmap_path: Option<PathBuf>,
    /// The electron-builder update manifest (latest-mac.yml) for arm64
    #[arg(long)]
    macos_arm64_update_manifest_path: Option<PathBuf>,
    /// The x64 macOS DMG
    #[arg(long)]
    macos_x64_dmg_path: Option<PathBuf>,
    /// The x64 macOS ZIP used for auto updates
    #[arg(long)]
    macos_x64_zip_path: Option<PathBuf>,
    /// The blockmap of the x64 macOS ZIP
    #[arg(long)]
    macos_x64_zip_blockmap_path: Option<PathBuf>,
    /// The electron-builder update manifest (latest-mac.yml) for x64
    #[arg(long)]
    macos_x64_update_manifest_path: Option<PathBuf>,

    /// The folder of the Tauri host's package (packages/dashql-tauri/scripts/package_macos.sh):
    /// `DashQL-<version>-universal.{dmg,app.tar.gz,app.tar.gz.sig}` and the feed `latest.json`
    #[arg(long)]
    tauri_package_dir: Option<PathBuf>,
    /// Hand off the Electron apps of the channel to the Tauri app: publish `DashQL-<version>-universal.zip` of the
    /// package for Squirrel.Mac and `handoff-mac.yml`, the Electron apps copy their storage and update to it. The
    /// release has no Electron app, `latest-mac.yml` stays at the last one
    #[arg(long, requires = "tauri_package_dir")]
    tauri_handoff: bool,
}

/// Publish with the R2 credentials of `env`
pub async fn publish(args: PublishArgs, env: &Env) -> Result<()> {
    // Is a dry-run?
    if args.dry_run {
        log::info!("DRY RUN, no persistent changes will be made");
    }

    // The artifacts know their version, a tag that was pushed after the build must not change it
    let electron = electron_artifacts(&args)?;
    let artifact_version = match (&electron, &args.tauri_package_dir) {
        (Some(electron), _) => {
            let arm64_version = read_manifest_version(&std::fs::read_to_string(&electron.arm64_update_manifest)?)?;
            let x64_version = read_manifest_version(&std::fs::read_to_string(&electron.x64_update_manifest)?)?;
            if arm64_version != x64_version {
                return Err(anyhow!(
                    "the artifacts differ in their version: arm64 {}, x64 {}",
                    arm64_version,
                    x64_version
                ));
            }
            arm64_version
        }
        (None, Some(tauri)) => read_tauri_feed_version(&tauri.join("latest.json"))?,
        (None, None) => return Err(anyhow!("a release needs the artifacts of Electron or of the Tauri host")),
    };
    // The channel of a build is part of its version (bazel/versioning.bzl), a run publishes only to it
    if channel_of(&artifact_version) != args.channel {
        return Err(anyhow!(
            "refusing to publish {} of the channel {} to the channel {}",
            artifact_version,
            channel_of(&artifact_version),
            args.channel
        ));
    }
    // dev is DashQL Dev, the Tauri host on its own: no Electron app updates from it and none hands off to it
    if args.channel == ReleaseChannel::Dev && (electron.is_some() || args.tauri_handoff) {
        return Err(anyhow!("the channel dev has the Tauri host only, without Electron and without the handoff"));
    }
    // An Electron app of the version of the handoff would be up to date and never hand off: electron-updater takes only
    // a newer version. latest-mac.yml stays at the last Electron release, which every handoff is newer than
    if electron.is_some() && args.tauri_handoff {
        return Err(anyhow!("a release with the handoff has no Electron app, it would be up to date"));
    }
    if args.channel != ReleaseChannel::Dev && electron.is_none() && !args.tauri_handoff {
        return Err(anyhow!("the channel {} needs the artifacts of Electron or the handoff", args.channel));
    }

    // Resolve the git version
    let git_repo = collect_git_info(&args.source_dir)?;
    log::info!("git description: {}", &git_repo.version.description);

    let version = build_release_version(artifact_version);
    log::info!("release version: {}", &version.version);
    log::info!("release id: {}", &version.id);
    log::info!("release channel: {}", &version.channel);

    let tauri = args.tauri_package_dir.map(|dir| TauriArtifacts { dir, handoff: args.tauri_handoff });

    // Build the release
    let url = "https://get.dashql.app".to_string();
    let rel = Release::build(ReleaseArgs {
        remote_base_url: url.clone(),
        git_repo: git_repo.clone(),
        release_version: version,
        electron,
        tauri,
    })
    .await?;

    // Check R2 credentials
    let remote_access = RemoteAccess::from_env(env)?;
    log::info!("r2 bucket: **** (from environment)");
    log::info!("r2 access key id: **** (from environment)");
    log::info!("r2 secret access key: **** (from environment)");

    let r2_client = remote_access.r2_client();

    // Publish the release
    if !args.dry_run {
        rel.publish(&r2_client).await?;
    }
    Ok(())
}

/// The artifacts of Electron, all of them or none
fn electron_artifacts(args: &PublishArgs) -> Result<Option<ElectronArtifacts>> {
    let paths = [
        &args.macos_arm64_dmg_path,
        &args.macos_arm64_zip_path,
        &args.macos_arm64_zip_blockmap_path,
        &args.macos_arm64_update_manifest_path,
        &args.macos_x64_dmg_path,
        &args.macos_x64_zip_path,
        &args.macos_x64_zip_blockmap_path,
        &args.macos_x64_update_manifest_path,
    ];
    let [Some(arm64_dmg), Some(arm64_zip), Some(arm64_zip_blockmap), Some(arm64_update_manifest), Some(x64_dmg), Some(x64_zip), Some(x64_zip_blockmap), Some(x64_update_manifest)] =
        paths.map(Clone::clone)
    else {
        if paths.iter().any(|path| path.is_some()) {
            return Err(anyhow!("a release needs every artifact of Electron or none"));
        }
        return Ok(None);
    };
    Ok(Some(ElectronArtifacts {
        arm64_dmg,
        arm64_zip,
        arm64_zip_blockmap,
        arm64_update_manifest,
        x64_dmg,
        x64_zip,
        x64_zip_blockmap,
        x64_update_manifest,
    }))
}

/// The version of the feed of the Tauri host, `latest.json` of packages/dashql-tauri/scripts/package_macos.sh
fn read_tauri_feed_version(feed: &std::path::Path) -> Result<Version> {
    let feed: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(feed)?)?;
    let version = feed.get("version").and_then(|version| version.as_str()).unwrap_or_default();
    Version::parse(version).map_err(|e| anyhow!("invalid version in the Tauri feed: {}: {}", version, e))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_s3::{git_repository, FakeS3, TempDir};

    /// The arguments of the publish workflow for a repository and its artifacts
    fn args(source: &TempDir, artifacts: &TempDir, version: &str, channel: &str, extra: &[String]) -> PublishArgs {
        let manifest = format!("version: {version}\npath: DashQL.zip\n").into_bytes();
        let mut argv: Vec<String> = vec![
            "publish".into(),
            "--channel".into(),
            channel.into(),
            "--source-dir".into(),
            source.path().display().to_string(),
        ];
        for (flag, name, content) in [
            ("--macos-arm64-dmg-path", "arm64.dmg", &b"dmg"[..]),
            ("--macos-arm64-zip-path", "arm64.zip", &b"zip"[..]),
            ("--macos-arm64-zip-blockmap-path", "arm64.zip.blockmap", &b"map"[..]),
            ("--macos-arm64-update-manifest-path", "arm64.yml", &manifest[..]),
            ("--macos-x64-dmg-path", "x64.dmg", &b"dmg"[..]),
            ("--macos-x64-zip-path", "x64.zip", &b"zip"[..]),
            ("--macos-x64-zip-blockmap-path", "x64.zip.blockmap", &b"map"[..]),
            ("--macos-x64-update-manifest-path", "x64.yml", &manifest[..]),
        ] {
            argv.push(flag.into());
            argv.push(artifacts.write(name, content).display().to_string());
        }
        argv.extend_from_slice(extra);
        PublishArgs::try_parse_from(argv).unwrap()
    }

    #[tokio::test]
    async fn publishes_a_stable_release_to_the_stable_channel_only() {
        let (source, artifacts) = (TempDir::new(), TempDir::new());
        git_repository(source.path(), "v1.2.3", 0);
        let s3 = FakeS3::start().await;
        publish(args(&source, &artifacts, "1.2.3", "stable", &[]), &s3.env()).await.unwrap();
        let pointer: serde_json::Value = serde_json::from_slice(&s3.object("stable.json").unwrap()).unwrap();
        assert_eq!(pointer["version"], "1.2.3");
        assert_eq!(s3.object("latest.json"), None);
    }

    #[tokio::test]
    async fn publishes_a_prerelease_to_the_latest_channel_only() {
        let (source, artifacts) = (TempDir::new(), TempDir::new());
        git_repository(source.path(), "v1.2.3", 2);
        let s3 = FakeS3::start().await;
        publish(args(&source, &artifacts, "1.2.4-latest.2.gabc", "latest", &[]), &s3.env()).await.unwrap();
        let pointer: serde_json::Value = serde_json::from_slice(&s3.object("latest.json").unwrap()).unwrap();
        assert_eq!(pointer["version"], "1.2.4-latest.2.gabc");
        assert_eq!(s3.object("stable.json"), None);
    }

    #[tokio::test]
    async fn a_tag_pushed_after_the_build_does_not_change_the_release() {
        let (source, artifacts) = (TempDir::new(), TempDir::new());
        git_repository(source.path(), "v1.2.3", 0);
        let s3 = FakeS3::start().await;
        publish(args(&source, &artifacts, "1.2.3-latest.7.gabc", "latest", &[]), &s3.env()).await.unwrap();
        let pointer: serde_json::Value = serde_json::from_slice(&s3.object("latest.json").unwrap()).unwrap();
        assert_eq!(pointer["version"], "1.2.3-latest.7.gabc");
        assert_eq!(s3.object("stable.json"), None);
        assert_eq!(s3.object("releases/1.2.3/metadata.json"), None);
    }

    #[tokio::test]
    async fn refuses_a_version_of_another_channel() {
        let (source, artifacts) = (TempDir::new(), TempDir::new());
        git_repository(source.path(), "v1.2.3", 2);
        let s3 = FakeS3::start().await;
        for (version, channel) in [
            ("1.2.4-latest.2.gabc", "stable"),
            ("1.2.4-dev.2.gabc", "latest"),
            ("1.2.3", "latest"),
            ("1.2.4-latest.2.gabc", "dev"),
        ] {
            let error = publish(args(&source, &artifacts, version, channel, &[]), &s3.env()).await.unwrap_err();
            assert!(error.to_string().contains("refusing to publish"), "{version} to {channel}: {error}");
        }
        assert!(s3.requests().is_empty());
    }

    #[tokio::test]
    async fn refuses_a_release_without_artifacts() {
        let source = TempDir::new();
        let argv = ["publish", "--channel", "dev", "--source-dir", &source.path().display().to_string()];
        let error = publish(PublishArgs::try_parse_from(argv).unwrap(), &Env::new()).await.unwrap_err();
        assert!(error.to_string().contains("needs the artifacts of Electron or of the Tauri host"), "{error}");
    }

    #[tokio::test]
    async fn refuses_artifacts_of_different_versions() {
        let (source, artifacts) = (TempDir::new(), TempDir::new());
        git_repository(source.path(), "v1.2.3", 2);
        let s3 = FakeS3::start().await;
        let args = args(&source, &artifacts, "1.2.4-latest.2.gabc", "latest", &[]);
        artifacts.write("x64.yml", b"version: 1.2.4-latest.1.gabc\npath: DashQL.zip\n");
        let error = publish(args, &s3.env()).await.unwrap_err();
        assert!(error.to_string().contains("differ in their version"), "{error}");
        assert!(s3.requests().is_empty());
    }

    /// The arguments of the Tauri package of a version
    fn tauri_args(artifacts: &TempDir, version: &str) -> Vec<String> {
        let name = format!("DashQL-{version}-universal");
        let feed = serde_json::json!({
            "version": version,
            "platforms": { "darwin-universal": { "url": format!("{name}.app.tar.gz"), "signature": "c2ln" } },
        });
        artifacts.write(&format!("{name}.dmg"), b"dmg");
        artifacts.write(&format!("{name}.app.tar.gz"), b"tgz");
        artifacts.write(&format!("{name}.app.tar.gz.sig"), b"c2ln");
        artifacts.write("latest.json", feed.to_string().as_bytes());
        vec!["--tauri-package-dir".into(), artifacts.path().display().to_string()]
    }

    #[tokio::test]
    async fn publishes_the_tauri_host_beside_electron() {
        let (source, artifacts) = (TempDir::new(), TempDir::new());
        git_repository(source.path(), "v1.2.3", 0);
        let s3 = FakeS3::start().await;
        let tauri = tauri_args(&artifacts, "1.2.3");
        publish(args(&source, &artifacts, "1.2.3", "stable", &tauri), &s3.env()).await.unwrap();
        let feed: serde_json::Value =
            serde_json::from_slice(&s3.object("channels/stable/macos/latest.json").unwrap()).unwrap();
        assert_eq!(
            feed["platforms"]["darwin-universal"]["url"],
            "https://get.dashql.app/releases/1.2.3/DashQL-1.2.3-universal.app.tar.gz"
        );
        assert!(s3.object("channels/stable/macos/arm64/latest-mac.yml").is_some());
    }

    /// The arguments of the publish workflow without Electron: the Tauri host only
    fn tauri_only_args(source: &TempDir, artifacts: &TempDir, version: &str, channel: &str) -> PublishArgs {
        let mut argv: Vec<String> = vec![
            "publish".into(),
            "--channel".into(),
            channel.into(),
            "--source-dir".into(),
            source.path().display().to_string(),
        ];
        argv.extend(tauri_args(artifacts, version));
        PublishArgs::try_parse_from(argv).unwrap()
    }

    #[tokio::test]
    async fn publishes_the_tauri_host_alone_to_the_dev_channel() {
        let (source, artifacts) = (TempDir::new(), TempDir::new());
        git_repository(source.path(), "v1.2.3", 2);
        let s3 = FakeS3::start().await;
        publish(tauri_only_args(&source, &artifacts, "1.2.4-dev.2.gabc", "dev"), &s3.env()).await.unwrap();
        let feed: serde_json::Value =
            serde_json::from_slice(&s3.object("channels/dev/macos/latest.json").unwrap()).unwrap();
        assert_eq!(feed["version"], "1.2.4-dev.2.gabc");
        let pointer: serde_json::Value = serde_json::from_slice(&s3.object("dev.json").unwrap()).unwrap();
        assert_eq!(pointer["version"], "1.2.4-dev.2.gabc");
        assert!(s3.object_keys().iter().all(|key| !key.contains("latest-mac.yml")), "{:?}", s3.object_keys());
        assert_eq!(s3.object("latest.json"), None);
        assert_eq!(s3.object("stable.json"), None);
    }

    #[tokio::test]
    async fn refuses_electron_and_the_handoff_on_the_dev_channel() {
        let (source, artifacts) = (TempDir::new(), TempDir::new());
        git_repository(source.path(), "v1.2.3", 2);
        let s3 = FakeS3::start().await;
        let version = "1.2.4-dev.2.gabc";
        let tauri = tauri_args(&artifacts, version);
        let error = publish(args(&source, &artifacts, version, "dev", &tauri), &s3.env()).await.unwrap_err();
        assert!(error.to_string().contains("Tauri host only"), "{error}");
        let mut handoff = tauri_only_args(&source, &artifacts, version, "dev");
        handoff.tauri_handoff = true;
        let error = publish(handoff, &s3.env()).await.unwrap_err();
        assert!(error.to_string().contains("Tauri host only"), "{error}");
        assert!(s3.requests().is_empty());
    }

    #[tokio::test]
    async fn the_handoff_leaves_the_feed_of_electron_at_the_last_electron_release() {
        let (source, electron, tauri) = (TempDir::new(), TempDir::new(), TempDir::new());
        git_repository(source.path(), "v1.2.3", 3);
        let s3 = FakeS3::start().await;
        publish(args(&source, &electron, "1.2.4-latest.2.gabc", "latest", &[]), &s3.env()).await.unwrap();
        let version = "1.2.4-latest.3.gabc";
        tauri.write(&format!("DashQL-{version}-universal.zip"), b"zip");
        let mut handoff = tauri_only_args(&source, &tauri, version, "latest");
        handoff.tauri_handoff = true;
        publish(handoff, &s3.env()).await.unwrap();
        for arch in ["arm64", "x64"] {
            let version_of = |manifest: &str| {
                let content = s3.object(&format!("channels/latest/macos/{arch}/{manifest}")).unwrap();
                read_manifest_version(std::str::from_utf8(&content).unwrap()).unwrap()
            };
            assert_eq!(version_of("latest-mac.yml").to_string(), "1.2.4-latest.2.gabc");
            assert_eq!(version_of("handoff-mac.yml").to_string(), version);
            assert!(version_of("handoff-mac.yml") > version_of("latest-mac.yml"));
        }
        let pointer: serde_json::Value = serde_json::from_slice(&s3.object("latest.json").unwrap()).unwrap();
        assert_eq!(pointer["version"], version);
    }

    #[tokio::test]
    async fn refuses_electron_in_a_release_with_the_handoff() {
        let (source, artifacts) = (TempDir::new(), TempDir::new());
        git_repository(source.path(), "v1.2.3", 2);
        let s3 = FakeS3::start().await;
        let version = "1.2.4-latest.2.gabc";
        let mut extra = tauri_args(&artifacts, version);
        extra.push("--tauri-handoff".into());
        let error = publish(args(&source, &artifacts, version, "latest", &extra), &s3.env()).await.unwrap_err();
        assert!(error.to_string().contains("has no Electron app"), "{error}");
        assert!(s3.requests().is_empty());
    }

    #[tokio::test]
    async fn the_channels_of_electron_need_all_of_its_artifacts() {
        let (source, artifacts) = (TempDir::new(), TempDir::new());
        git_repository(source.path(), "v1.2.3", 0);
        let s3 = FakeS3::start().await;
        let tauri_only = tauri_only_args(&source, &artifacts, "1.2.3", "stable");
        let error = publish(tauri_only, &s3.env()).await.unwrap_err();
        assert!(error.to_string().contains("needs the artifacts of Electron"), "{error}");
        let mut partial = args(&source, &artifacts, "1.2.3", "stable", &[]);
        partial.macos_x64_zip_blockmap_path = None;
        let error = publish(partial, &s3.env()).await.unwrap_err();
        assert!(error.to_string().contains("every artifact of Electron or none"), "{error}");
        assert!(s3.requests().is_empty());
    }

    #[test]
    fn the_handoff_needs_the_tauri_package() {
        let source = TempDir::new();
        let source = source.path().display().to_string();
        let argv = ["publish", "--channel", "stable", "--source-dir", &source].map(str::to_string);
        let tauri = ["--tauri-package-dir".to_string(), "dist/tauri".to_string()];
        assert!(PublishArgs::try_parse_from(argv.iter().chain(&tauri)).is_ok());
        let handoff = ["--tauri-handoff".to_string()];
        assert!(PublishArgs::try_parse_from(argv.iter().chain(&tauri).chain(&handoff)).is_ok());
        assert!(PublishArgs::try_parse_from(argv.iter().chain(&handoff)).is_err());
    }

    #[tokio::test]
    async fn a_dry_run_uploads_nothing() {
        let (source, artifacts) = (TempDir::new(), TempDir::new());
        git_repository(source.path(), "v1.2.3", 0);
        let s3 = FakeS3::start().await;
        publish(args(&source, &artifacts, "1.2.3", "stable", &["--dry-run".to_string()]), &s3.env()).await.unwrap();
        assert!(s3.requests().is_empty());
    }

    #[tokio::test]
    async fn stops_before_uploading_without_a_repository() {
        let (source, artifacts) = (TempDir::new(), TempDir::new());
        let s3 = FakeS3::start().await;
        assert!(publish(args(&source, &artifacts, "1.2.3", "stable", &[]), &s3.env()).await.is_err());
        assert!(s3.requests().is_empty());
    }

    #[tokio::test]
    async fn needs_credentials() {
        let (source, artifacts) = (TempDir::new(), TempDir::new());
        git_repository(source.path(), "v1.2.3", 0);
        let env = Env::from([
            ("DASHQL_GET_R2_ENDPOINT".to_string(), "http://127.0.0.1:1".to_string()),
            ("DASHQL_GET_R2_ACCESS_KEY_ID".to_string(), "key".to_string()),
        ]);
        let error = publish(args(&source, &artifacts, "1.2.3", "stable", &[]), &env).await.unwrap_err();
        assert!(error.to_string().contains("DASHQL_GET_R2_SECRET_ACCESS_KEY"), "{error}");
    }
}
