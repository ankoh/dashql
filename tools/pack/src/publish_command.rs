use crate::{
    git_info::collect_git_info,
    release::{Release, ReleaseArgs, TauriArtifacts},
    release_version::{build_release_version, read_manifest_version, ReleaseChannel},
    remote_access::RemoteAccess,
};

use anyhow::{anyhow, Result};
use clap::Parser;
use std::path::PathBuf;

/// Publish the macOS artifacts of a release to R2: Electron, and the Tauri host beside it if given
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

    /// The arm64 macOS DMG
    #[arg(long, required = true)]
    macos_arm64_dmg_path: PathBuf,
    /// The arm64 macOS ZIP used for auto updates
    #[arg(long, required = true)]
    macos_arm64_zip_path: PathBuf,
    /// The blockmap of the arm64 macOS ZIP
    #[arg(long, required = true)]
    macos_arm64_zip_blockmap_path: PathBuf,
    /// The electron-builder update manifest (latest-mac.yml) for arm64
    #[arg(long, required = true)]
    macos_arm64_update_manifest_path: PathBuf,
    /// The x64 macOS DMG
    #[arg(long, required = true)]
    macos_x64_dmg_path: PathBuf,
    /// The x64 macOS ZIP used for auto updates
    #[arg(long, required = true)]
    macos_x64_zip_path: PathBuf,
    /// The blockmap of the x64 macOS ZIP
    #[arg(long, required = true)]
    macos_x64_zip_blockmap_path: PathBuf,
    /// The electron-builder update manifest (latest-mac.yml) for x64
    #[arg(long, required = true)]
    macos_x64_update_manifest_path: PathBuf,

    /// The universal DMG of the Tauri host, the four Tauri artifacts go together
    #[arg(long, requires_all = ["tauri_update_archive_path", "tauri_update_signature_path", "tauri_update_feed_path"])]
    tauri_dmg_path: Option<PathBuf>,
    /// The `.app.tar.gz` that the updater of the Tauri host installs
    #[arg(long, requires = "tauri_dmg_path")]
    tauri_update_archive_path: Option<PathBuf>,
    /// The minisign signature of the archive
    #[arg(long, requires = "tauri_dmg_path")]
    tauri_update_signature_path: Option<PathBuf>,
    /// The feed of the channel of the Tauri host, latest.json of package_macos.sh
    #[arg(long, requires = "tauri_dmg_path")]
    tauri_update_feed_path: Option<PathBuf>,
    /// The `.zip` of the Tauri app for Squirrel.Mac. With it the Electron apps of the channel hand off their storage
    /// and update to the Tauri app through `handoff-mac.yml`, without it they stay on Electron.
    #[arg(long, requires = "tauri_dmg_path")]
    tauri_handoff_zip_path: Option<PathBuf>,
}

pub async fn publish(args: PublishArgs) -> Result<()> {
    // Is a dry-run?
    if args.dry_run {
        log::info!("DRY RUN, no persistent changes will be made");
    }

    // The artifacts know their version, a tag that was pushed after the build must not change it
    let artifact_version = read_manifest_version(&std::fs::read_to_string(&args.macos_arm64_update_manifest_path)?)?;
    let x64_version = read_manifest_version(&std::fs::read_to_string(&args.macos_x64_update_manifest_path)?)?;
    if artifact_version != x64_version {
        return Err(anyhow!("the artifacts differ in their version: arm64 {}, x64 {}", artifact_version, x64_version));
    }
    match (args.channel, artifact_version.pre.is_empty()) {
        (ReleaseChannel::Stable, false) => {
            return Err(anyhow!("refusing to publish the prerelease {} to the stable channel", artifact_version));
        }
        (ReleaseChannel::Latest, true) => {
            // The run of the tag owns this version, a second upload could replace the artifacts its feed points to
            log::warn!(
                "{} was built from a tagged commit, leaving the publish to the run of the tag",
                artifact_version
            );
            return Ok(());
        }
        _ => {}
    }

    // Resolve the git version
    let git_repo = collect_git_info(&args.source_dir)?;
    log::info!("git description: {}", &git_repo.version.description);

    let version = build_release_version(artifact_version, args.channel);
    log::info!("release version: {}", &version.version);
    log::info!("release id: {}", &version.id);
    log::info!("release channel: {}", &version.channel);

    let tauri = match (
        args.tauri_dmg_path,
        args.tauri_update_archive_path,
        args.tauri_update_signature_path,
        args.tauri_update_feed_path,
    ) {
        (Some(dmg_path), Some(update_archive_path), Some(update_signature_path), Some(update_feed_path)) => {
            Some(TauriArtifacts {
                dmg_path,
                update_archive_path,
                update_signature_path,
                update_feed_path,
                handoff_zip_path: args.tauri_handoff_zip_path,
            })
        }
        _ => None,
    };

    // Build the release
    let url = "https://get.dashql.app".to_string();
    let rel = Release::build(ReleaseArgs {
        remote_base_url: url.clone(),
        git_repo: git_repo.clone(),
        release_version: version,
        macos_arm64_dmg_path: args.macos_arm64_dmg_path,
        macos_arm64_zip_path: args.macos_arm64_zip_path,
        macos_arm64_zip_blockmap_path: args.macos_arm64_zip_blockmap_path,
        macos_arm64_update_manifest_path: args.macos_arm64_update_manifest_path,
        macos_x64_dmg_path: args.macos_x64_dmg_path,
        macos_x64_zip_path: args.macos_x64_zip_path,
        macos_x64_zip_blockmap_path: args.macos_x64_zip_blockmap_path,
        macos_x64_update_manifest_path: args.macos_x64_update_manifest_path,
        tauri,
    })
    .await?;

    // Check R2 credentials
    let remote_access = RemoteAccess::from_env()?;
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_s3::{git_repository, FakeS3, TempDir, ENV_LOCK};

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

    fn point_to(s3: &FakeS3) {
        std::env::set_var("DASHQL_GET_R2_ENDPOINT", s3.endpoint());
        std::env::set_var("DASHQL_GET_R2_ACCESS_KEY_ID", "key");
        std::env::set_var("DASHQL_GET_R2_SECRET_ACCESS_KEY", "secret");
    }

    #[tokio::test]
    async fn publishes_a_stable_release_to_the_stable_channel_only() {
        let _guard = ENV_LOCK.lock().await;
        let (source, artifacts) = (TempDir::new(), TempDir::new());
        git_repository(source.path(), "v1.2.3", 0);
        let s3 = FakeS3::start().await;
        point_to(&s3);
        publish(args(&source, &artifacts, "1.2.3", "stable", &[])).await.unwrap();
        let pointer: serde_json::Value = serde_json::from_slice(&s3.object("stable.json").unwrap()).unwrap();
        assert_eq!(pointer["version"], "1.2.3");
        assert_eq!(s3.object("latest.json"), None);
    }

    #[tokio::test]
    async fn publishes_a_prerelease_to_the_latest_channel_only() {
        let _guard = ENV_LOCK.lock().await;
        let (source, artifacts) = (TempDir::new(), TempDir::new());
        git_repository(source.path(), "v1.2.3", 2);
        let s3 = FakeS3::start().await;
        point_to(&s3);
        publish(args(&source, &artifacts, "1.2.4-dev.2", "latest", &[])).await.unwrap();
        let pointer: serde_json::Value = serde_json::from_slice(&s3.object("latest.json").unwrap()).unwrap();
        assert_eq!(pointer["version"], "1.2.4-dev.2");
        assert_eq!(s3.object("stable.json"), None);
    }

    #[tokio::test]
    async fn a_tag_pushed_after_the_build_does_not_change_the_release() {
        let _guard = ENV_LOCK.lock().await;
        let (source, artifacts) = (TempDir::new(), TempDir::new());
        git_repository(source.path(), "v1.2.3", 0);
        let s3 = FakeS3::start().await;
        point_to(&s3);
        publish(args(&source, &artifacts, "1.2.3-dev.7", "latest", &[])).await.unwrap();
        let pointer: serde_json::Value = serde_json::from_slice(&s3.object("latest.json").unwrap()).unwrap();
        assert_eq!(pointer["version"], "1.2.3-dev.7");
        assert_eq!(s3.object("stable.json"), None);
        assert_eq!(s3.object("releases/1.2.3/metadata.json"), None);
    }

    #[tokio::test]
    async fn leaves_a_build_of_a_tagged_commit_to_the_run_of_the_tag() {
        let _guard = ENV_LOCK.lock().await;
        let (source, artifacts) = (TempDir::new(), TempDir::new());
        git_repository(source.path(), "v1.2.3", 0);
        let s3 = FakeS3::start().await;
        point_to(&s3);
        publish(args(&source, &artifacts, "1.2.3", "latest", &[])).await.unwrap();
        assert!(s3.requests().is_empty());
    }

    #[tokio::test]
    async fn refuses_a_prerelease_on_the_stable_channel() {
        let _guard = ENV_LOCK.lock().await;
        let (source, artifacts) = (TempDir::new(), TempDir::new());
        git_repository(source.path(), "v1.2.3", 2);
        let s3 = FakeS3::start().await;
        point_to(&s3);
        let error = publish(args(&source, &artifacts, "1.2.4-dev.2", "stable", &[])).await.unwrap_err();
        assert!(error.to_string().contains("refusing to publish the prerelease"), "{error}");
        assert!(s3.requests().is_empty());
    }

    #[tokio::test]
    async fn refuses_artifacts_of_different_versions() {
        let _guard = ENV_LOCK.lock().await;
        let (source, artifacts) = (TempDir::new(), TempDir::new());
        git_repository(source.path(), "v1.2.3", 2);
        let s3 = FakeS3::start().await;
        point_to(&s3);
        let args = args(&source, &artifacts, "1.2.4-dev.2", "latest", &[]);
        artifacts.write("x64.yml", b"version: 1.2.4-dev.1\npath: DashQL.zip\n");
        let error = publish(args).await.unwrap_err();
        assert!(error.to_string().contains("differ in their version"), "{error}");
        assert!(s3.requests().is_empty());
    }

    /// The arguments of the Tauri artifacts of a version
    fn tauri_args(artifacts: &TempDir, version: &str) -> Vec<String> {
        let feed = serde_json::json!({
            "version": version,
            "platforms": { "darwin-universal": { "url": "DashQL.app.tar.gz", "signature": "c2ln" } },
        });
        let mut argv = Vec::new();
        for (flag, name, content) in [
            ("--tauri-dmg-path", "DashQL-universal.dmg", &b"dmg"[..]),
            ("--tauri-update-archive-path", "DashQL.app.tar.gz", &b"tgz"[..]),
            ("--tauri-update-signature-path", "DashQL.app.tar.gz.sig", &b"c2ln"[..]),
            ("--tauri-update-feed-path", "latest.json", feed.to_string().as_bytes()),
        ] {
            argv.push(flag.into());
            argv.push(artifacts.write(name, content).display().to_string());
        }
        argv
    }

    #[tokio::test]
    async fn publishes_the_tauri_host_beside_electron() {
        let _guard = ENV_LOCK.lock().await;
        let (source, artifacts) = (TempDir::new(), TempDir::new());
        git_repository(source.path(), "v1.2.3", 0);
        let s3 = FakeS3::start().await;
        point_to(&s3);
        let tauri = tauri_args(&artifacts, "1.2.3");
        publish(args(&source, &artifacts, "1.2.3", "stable", &tauri)).await.unwrap();
        let feed: serde_json::Value =
            serde_json::from_slice(&s3.object("channels/stable/macos/latest.json").unwrap()).unwrap();
        assert_eq!(
            feed["platforms"]["darwin-universal"]["url"],
            "https://get.dashql.app/releases/1.2.3/DashQL.app.tar.gz"
        );
        assert!(s3.object("channels/stable/macos/arm64/latest-mac.yml").is_some());
    }

    #[test]
    fn the_tauri_artifacts_go_together() {
        let (source, artifacts) = (TempDir::new(), TempDir::new());
        let mut argv = vec!["publish".to_string(), "--channel".into(), "stable".into(), "--source-dir".into()];
        argv.push(source.path().display().to_string());
        for flag in [
            "--macos-arm64-dmg-path",
            "--macos-arm64-zip-path",
            "--macos-arm64-zip-blockmap-path",
            "--macos-arm64-update-manifest-path",
            "--macos-x64-dmg-path",
            "--macos-x64-zip-path",
            "--macos-x64-zip-blockmap-path",
            "--macos-x64-update-manifest-path",
        ] {
            argv.extend([flag.to_string(), "x".to_string()]);
        }
        let tauri = tauri_args(&artifacts, "1.2.3");
        assert!(PublishArgs::try_parse_from(argv.iter().chain(&tauri)).is_ok());
        assert!(PublishArgs::try_parse_from(argv.iter().chain(&tauri[..2])).is_err());
        assert!(PublishArgs::try_parse_from(argv.iter().chain(&tauri[2..4])).is_err());
        let handoff = ["--tauri-handoff-zip-path".to_string(), "DashQL-1.2.3-universal.zip".to_string()];
        assert!(PublishArgs::try_parse_from(argv.iter().chain(&tauri).chain(&handoff)).is_ok());
        assert!(PublishArgs::try_parse_from(argv.iter().chain(&handoff)).is_err());
    }

    #[tokio::test]
    async fn a_dry_run_uploads_nothing() {
        let _guard = ENV_LOCK.lock().await;
        let (source, artifacts) = (TempDir::new(), TempDir::new());
        git_repository(source.path(), "v1.2.3", 0);
        let s3 = FakeS3::start().await;
        point_to(&s3);
        publish(args(&source, &artifacts, "1.2.3", "stable", &["--dry-run".to_string()])).await.unwrap();
        assert!(s3.requests().is_empty());
    }

    #[tokio::test]
    async fn stops_before_uploading_without_a_repository() {
        let _guard = ENV_LOCK.lock().await;
        let (source, artifacts) = (TempDir::new(), TempDir::new());
        let s3 = FakeS3::start().await;
        point_to(&s3);
        assert!(publish(args(&source, &artifacts, "1.2.3", "stable", &[])).await.is_err());
        assert!(s3.requests().is_empty());
    }

    #[tokio::test]
    async fn needs_credentials() {
        let _guard = ENV_LOCK.lock().await;
        let (source, artifacts) = (TempDir::new(), TempDir::new());
        git_repository(source.path(), "v1.2.3", 0);
        std::env::remove_var("DASHQL_GET_R2_SECRET_ACCESS_KEY");
        std::env::set_var("DASHQL_GET_R2_ENDPOINT", "http://127.0.0.1:1");
        std::env::set_var("DASHQL_GET_R2_ACCESS_KEY_ID", "key");
        let error = publish(args(&source, &artifacts, "1.2.3", "stable", &[])).await.unwrap_err();
        assert!(error.to_string().contains("DASHQL_GET_R2_SECRET_ACCESS_KEY"), "{error}");
    }
}
