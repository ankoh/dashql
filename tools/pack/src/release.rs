use aws_sdk_s3::primitives::ByteStream;
use chrono::prelude::*;
use futures::StreamExt;
use std::path::PathBuf;
use std::{collections::HashMap, io::Read};

use crate::{
    badge::build_version_badge,
    git_info::GitInfo,
    release_metadata::{
        Architecture, Bundle, BundleTarget, BundleType, Platform, ReleaseMetadata, UpdateArtifact, UpdateManifest,
    },
    release_version::ReleaseVersion,
    remote_paths::{
        derive_remote_paths, electron_channel_manifest, electron_handoff_manifest, tauri_channel_feed, RemotePaths,
        HANDOFF_MINIMUM_SYSTEM_VERSION, TAURI_FEED_TARGET,
    },
};
use base64::Engine as _;
use sha2::Digest as _;

const LATEST_BADGE_PATH: &str = "channels/latest/badge.svg";

/// A local file to upload into the release bucket
#[derive(Debug)]
pub struct FileUpload {
    /// The local path of the file
    pub source_path: PathBuf,
    /// The object key in the release bucket
    pub remote_path: String,
}

/// A release prepared for upload, with its artifacts, metadata and channel pointers
#[derive(Default, Debug)]
pub struct Release {
    /// The artifact uploads, keyed by remote path
    pub file_uploads: HashMap<String, FileUpload>,
    /// The metadata of the release
    pub release_metadata: ReleaseMetadata,
    /// The object key of the release metadata
    pub release_metadata_path: String,
    /// The update manifest of the release
    pub release_update_manifest: UpdateManifest,
    /// The object key of the release update manifest
    pub release_update_manifest_path: String,
    /// The channel metadata key that is pointed to this release
    pub channel_metadata_path: &'static str,
    /// The channel update manifest key that is pointed to this release
    pub channel_update_manifest_path: &'static str,
    /// The electron-builder channel manifests as `(object key, content)` pairs
    pub electron_channel_manifests: Vec<(String, Vec<u8>)>,
    /// The feed of the updater of the Tauri host as `(object key, content)`, for a release with its artifacts
    pub tauri_channel_feed: Option<(String, Vec<u8>)>,
    /// The manifests of the handoff from Electron to the Tauri host as `(object key, content)`, `handoff-mac.yml`
    pub electron_handoff_manifests: Vec<(String, Vec<u8>)>,
    /// The SVG version badge, only a release of the latest channel has one
    pub latest_badge: Option<Vec<u8>>,
}

/// The inputs for building a [`Release`]
pub struct ReleaseArgs {
    /// The public base URL of the release bucket, e.g. `https://get.dashql.app`
    pub remote_base_url: String,
    /// The git information of the released commit
    pub git_repo: GitInfo,
    /// The version, id and channel of the release
    pub release_version: ReleaseVersion,
    /// The artifacts of the Electron app, none in a release of the Tauri host only (the channel dev)
    pub electron: Option<ElectronArtifacts>,
    /// The artifacts of the Tauri host, published beside Electron until it replaces it (docs/wip/tauri_migration.md)
    pub tauri: Option<TauriArtifacts>,
}

/// The artifacts of the Electron app of a release, one build per architecture
#[derive(Debug, Clone)]
pub struct ElectronArtifacts {
    /// The path of the arm64 macOS DMG
    pub arm64_dmg: PathBuf,
    /// The path of the arm64 macOS ZIP used for auto updates
    pub arm64_zip: PathBuf,
    /// The path of the blockmap of the arm64 macOS ZIP
    pub arm64_zip_blockmap: PathBuf,
    /// The path of the electron-builder update manifest for arm64
    pub arm64_update_manifest: PathBuf,
    /// The path of the x64 macOS DMG
    pub x64_dmg: PathBuf,
    /// The path of the x64 macOS ZIP used for auto updates
    pub x64_zip: PathBuf,
    /// The path of the blockmap of the x64 macOS ZIP
    pub x64_zip_blockmap: PathBuf,
    /// The path of the electron-builder update manifest for x64
    pub x64_update_manifest: PathBuf,
}

/// The artifacts of the Tauri host of a release: the folder of packages/dashql-tauri/scripts/package_macos.sh with
/// `DashQL-<version>-universal.{dmg,app.tar.gz,app.tar.gz.sig,zip}` and the feed `latest.json`
#[derive(Debug, Clone)]
pub struct TauriArtifacts {
    /// The folder of the package
    pub dir: PathBuf,
    /// Hand off from Electron: publish the `.zip` of the app for Squirrel.Mac, the Electron apps of the channel update
    /// to the Tauri app (docs/wip/tauri_migration.md, phase 3)
    pub handoff: bool,
}

impl TauriArtifacts {
    /// The artifact of a version, `DashQL-<version>-universal<suffix>`
    fn artifact(&self, version: &semver::Version, suffix: &str) -> PathBuf {
        self.dir.join(format!("DashQL-{version}-universal{suffix}"))
    }
}

/// The SHA-512 of a file in base64, as electron-builder writes it into `latest-mac.yml`, and its size
fn sha512_of(path: &PathBuf) -> anyhow::Result<(String, u64)> {
    let mut file = std::fs::File::open(path)?;
    let mut hasher = sha2::Sha512::new();
    let mut buffer = vec![0; 1 << 20];
    let mut size = 0;
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        size += read as u64;
    }
    Ok((base64::engine::general_purpose::STANDARD.encode(hasher.finalize()), size))
}

/// The manifest of the handoff for electron-updater: the `.zip` of the Tauri app as the update of the Electron app of
/// either architecture, the app is universal
fn handoff_manifest(version: &semver::Version, url: &str, sha512: &str, size: u64, date: &DateTime<Utc>) -> String {
    format!(
        "version: {version}\nfiles:\n  - url: {url}\n    sha512: {sha512}\n    size: {size}\npath: {url}\nsha512: {sha512}\n\
         releaseDate: '{}'\nminimumSystemVersion: {HANDOFF_MINIMUM_SYSTEM_VERSION}\n",
        date.to_rfc3339_opts(SecondsFormat::Millis, true)
    )
}

/// Add the uploads of the Tauri artifacts to `uploads` and return the feed of the channel. The feed must be of the
/// version of the release and carry the signature of the archive, its URL points to the archive in the release
fn add_tauri_artifacts(
    tauri: &TauriArtifacts,
    remote_base_url: &str,
    remote_paths: &RemotePaths,
    version: &semver::Version,
    uploads: &mut HashMap<String, FileUpload>,
) -> anyhow::Result<(String, Vec<u8>)> {
    // Beside the folders of Electron, the names tell the architecture
    let directory = &remote_paths.release_directory;
    let archive = tauri.artifact(version, ".app.tar.gz");
    let signature = tauri.artifact(version, ".app.tar.gz.sig");
    for artifact in [tauri.artifact(version, ".dmg"), archive.clone(), signature.clone()] {
        if !artifact.is_file() {
            return Err(anyhow::anyhow!("missing Tauri artifact: {:?}", artifact));
        }
        let remote_path = format!("{}/{}", directory, file_name(&artifact)?);
        uploads.insert(remote_path.clone(), FileUpload { source_path: artifact, remote_path });
    }

    let mut feed: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(tauri.dir.join("latest.json"))?)?;
    let feed_version = feed.get("version").and_then(|v| v.as_str()).unwrap_or_default();
    if semver::Version::parse(feed_version).ok().as_ref() != Some(version) {
        return Err(anyhow::anyhow!("the Tauri feed is of version {:?}, the release of {}", feed_version, version));
    }
    let signature = std::fs::read_to_string(&signature)?;
    let entry = feed
        .get_mut("platforms")
        .and_then(|platforms| platforms.get_mut(TAURI_FEED_TARGET))
        .ok_or_else(|| anyhow::anyhow!("the Tauri feed has no entry {}", TAURI_FEED_TARGET))?;
    if entry.get("signature").and_then(|s| s.as_str()).map(str::trim) != Some(signature.trim()) {
        return Err(anyhow::anyhow!("the Tauri feed doesn't carry the signature of its archive"));
    }
    let archive = file_name(&archive)?;
    entry["url"] = serde_json::Value::String(format!("{}/{}/{}", remote_base_url, directory, archive));
    Ok((tauri_channel_feed(remote_paths.channel), serde_json::to_vec_pretty(&feed)?))
}

/// Add the upload of the `.zip` of the handoff to `uploads` and return the manifests of the handoff of the channel
fn add_handoff(
    zip: &PathBuf,
    remote_base_url: &str,
    remote_paths: &RemotePaths,
    version: &semver::Version,
    date: &DateTime<Utc>,
    uploads: &mut HashMap<String, FileUpload>,
) -> anyhow::Result<Vec<(String, Vec<u8>)>> {
    if !zip.is_file() {
        return Err(anyhow::anyhow!("missing Tauri artifact: {:?}", zip));
    }
    let remote_path = format!("{}/{}", remote_paths.release_directory, file_name(zip)?);
    let url = format!("{}/{}", remote_base_url, remote_path);
    uploads.insert(remote_path.clone(), FileUpload { source_path: zip.clone(), remote_path });
    let (sha512, size) = sha512_of(zip)?;
    let manifest = handoff_manifest(version, &url, &sha512, size, date);
    Ok(["arm64", "x64"]
        .into_iter()
        .map(|arch| (electron_handoff_manifest(remote_paths.channel, arch), manifest.clone().into_bytes()))
        .collect())
}

fn file_name(path: &PathBuf) -> anyhow::Result<String> {
    path.file_name()
        .and_then(|value| value.to_str())
        .map(str::to_owned)
        .ok_or_else(|| anyhow::anyhow!("artifact path has no valid file name: {:?}", path))
}

impl Release {
    pub async fn build(args: ReleaseArgs) -> anyhow::Result<Self> {
        let remote_paths = derive_remote_paths(&args.release_version);

        let mut release = Release::default();
        let pub_date = Utc::now();

        // Prepare release metadata
        release.release_metadata_path = remote_paths.release_metadata.clone();
        release.release_metadata.release_id = args.release_version.id.to_string();
        release.release_metadata.version = args.release_version.version.clone();
        release.release_metadata.pub_date = pub_date.clone();
        release.release_metadata.update_manifest_url =
            format!("{}/{}", &args.remote_base_url, remote_paths.release_update.clone());
        release.release_metadata.git_commit_hash = args.git_repo.version.short_hash.clone();
        release.release_metadata.git_commit_url =
            format!("https://github.com/ankoh/dashql/tree/{}", &args.git_repo.version.short_hash);

        // Prepare update manifest
        release.release_update_manifest_path = remote_paths.release_update.clone();
        release.release_update_manifest.version = args.release_version.version.clone();
        release.release_update_manifest.pub_date = pub_date;
        release.release_update_manifest.notes = "".to_string(); // XXX Get from commit info
        if remote_paths.channel == "latest" {
            release.latest_badge = Some(build_version_badge(&args.release_version.version.to_string()).into_bytes());
        }

        // Prepare channel paths
        release.channel_metadata_path = remote_paths.channel_metadata;
        release.channel_update_manifest_path = remote_paths.channel_update;

        if args.electron.is_none() && args.tauri.is_none() {
            return Err(anyhow::anyhow!("a release needs the artifacts of Electron or of the Tauri host"));
        }
        let electron = args.electron.iter().flat_map(|electron| {
            [
                (
                    "arm64",
                    Architecture::Aarch64,
                    &electron.arm64_dmg,
                    &electron.arm64_zip,
                    &electron.arm64_zip_blockmap,
                    &electron.arm64_update_manifest,
                ),
                (
                    "x64",
                    Architecture::X86_64,
                    &electron.x64_dmg,
                    &electron.x64_zip,
                    &electron.x64_zip_blockmap,
                    &electron.x64_update_manifest,
                ),
            ]
        });
        for (arch, architecture, dmg, zip, blockmap, manifest) in electron {
            for artifact in [dmg, zip, blockmap] {
                if !artifact.is_file() {
                    return Err(anyhow::anyhow!("missing Electron artifact: {:?}", artifact));
                }
                let remote_path = format!("{}/macos/{}/{}", remote_paths.release_directory, arch, file_name(artifact)?);
                release
                    .file_uploads
                    .insert(remote_path.clone(), FileUpload { source_path: artifact.clone(), remote_path });
            }

            let dmg_name = file_name(dmg)?;
            let remote_path = format!("{}/macos/{}/{}", remote_paths.release_directory, arch, dmg_name);
            let remote_url = format!("{}/{}", &args.remote_base_url, remote_path);
            let bundle = Bundle {
                url: remote_url.clone(),
                signature: None,
                name: dmg_name,
                bundle_type: BundleType::Dmg,
                targets: vec![BundleTarget { platform: Platform::Darwin, arch: architecture }],
            };
            release.release_metadata.bundles.push(bundle);

            let zip_name = file_name(zip)?;
            let zip_remote_path = format!("{}/macos/{}/{}", remote_paths.release_directory, arch, zip_name);
            let update_artifact = UpdateArtifact {
                url: format!("{}/{}", &args.remote_base_url, zip_remote_path),
                signature: String::new(),
            };
            release
                .release_update_manifest
                .platforms
                .insert(BundleTarget { platform: Platform::Darwin, arch: architecture }, update_artifact);

            let manifest_text = std::fs::read_to_string(manifest)?;
            let artifact_base = format!("{}/{}/macos/{}/", args.remote_base_url, remote_paths.release_directory, arch);
            let manifest_text = manifest_text
                .replace(&format!("url: {}", zip_name), &format!("url: {}{}", artifact_base, zip_name))
                .replace(&format!("path: {}", zip_name), &format!("path: {}{}", artifact_base, zip_name));
            release
                .electron_channel_manifests
                .push((electron_channel_manifest(remote_paths.channel, arch), manifest_text.into_bytes()));
        }

        if let Some(tauri) = &args.tauri {
            release.tauri_channel_feed = Some(add_tauri_artifacts(
                tauri,
                &args.remote_base_url,
                &remote_paths,
                &args.release_version.version,
                &mut release.file_uploads,
            )?);
            if tauri.handoff {
                release.electron_handoff_manifests = add_handoff(
                    &tauri.artifact(&args.release_version.version, ".zip"),
                    &args.remote_base_url,
                    &remote_paths,
                    &args.release_version.version,
                    &pub_date,
                    &mut release.file_uploads,
                )?;
            }
            // Offer Tauri for new installs only once the channel can migrate existing Electron installs, or when the
            // channel has no Electron app
            if tauri.handoff || args.electron.is_none() {
                let dmg_name = file_name(&tauri.artifact(&args.release_version.version, ".dmg"))?;
                release.release_metadata.bundles = vec![Bundle {
                    url: format!("{}/{}/{}", args.remote_base_url, remote_paths.release_directory, dmg_name),
                    signature: None,
                    name: dmg_name,
                    bundle_type: BundleType::Dmg,
                    targets: vec![
                        BundleTarget { platform: Platform::Darwin, arch: Architecture::Aarch64 },
                        BundleTarget { platform: Platform::Darwin, arch: Architecture::X86_64 },
                    ],
                }];
            }
        }

        log::info!("{:?}", &release);
        Ok(release)
    }

    pub async fn publish(&self, client: &aws_sdk_s3::Client) -> anyhow::Result<()> {
        // Upload files one by one first to work around R2 upload issue
        for (_, file_upload) in self.file_uploads.iter() {
            let path = file_upload.remote_path.clone();
            let client = client.clone();
            log::info!("upload started, path={}", &path);

            let result = multipart_upload(&client, &file_upload.source_path, &path).await;
            match result {
                Ok(_) => {
                    log::info!("multipart upload finished, path={}", &path);
                }
                Err(e) => {
                    log::error!("multipart upload failed, path={}, error={}", &path, &e);
                    return Err(e);
                }
            }
        }

        // Serialize release metadata and update manifest and abort after serialization errors
        let release_metadata = serde_json::to_string_pretty(&self.release_metadata)?.as_bytes().to_vec();
        let update_manifest = serde_json::to_string_pretty(&self.release_update_manifest)?.as_bytes().to_vec();

        // Collect json file uploads
        let mut pending_uploads = vec![
            (self.release_metadata_path.clone(), &release_metadata),
            (self.release_update_manifest_path.clone(), &update_manifest),
        ];

        // Spawn json uploads for release files
        let mut upload_futures = futures::stream::FuturesUnordered::new();
        for (path, metadata) in pending_uploads.drain(..) {
            let path = path.clone();
            let bytes = ByteStream::from(metadata.to_vec());
            let client = client.clone();
            let content_type = if path.ends_with(".yml") { "application/yaml" } else { "application/json" };
            log::info!("upload started, path={}", &path);
            upload_futures.push(tokio::spawn(async move {
                client
                    .put_object()
                    .bucket("dashql-get")
                    .key(&path)
                    .body(bytes)
                    .content_type(content_type)
                    // Versioned release files are immutable, cache them aggressively.
                    .cache_control("public, max-age=31536000, immutable")
                    .send()
                    .await
                    .map_err(|e| (path.clone(), e))
                    .map(|_| path.clone())
            }));
        }

        // Join all uploads
        let mut upload_error: Option<anyhow::Error> = None;
        let mut channel_upload_error: Option<anyhow::Error> = None;
        while let Some(next) = upload_futures.next().await {
            match next {
                Ok(Ok(path)) => {
                    log::info!("upload finished, path={}", &path);
                }
                Ok(Err((path, e))) => {
                    log::error!("upload failed, path={}, error={}", &path, &e);
                    upload_error = Some(e.into());
                }
                Err(e) => {
                    log::error!("failed to join upload task, error={}", &e);
                    upload_error = Some(anyhow::format_err!("failed to join upload task, error={}", &e));
                }
            }
        }
        // Don't update the top-level release metadata if any of the release uploads failed
        if let Some(e) = upload_error {
            return Err(e);
        }

        // Update mutable channel pointers only after every immutable artifact is available.
        pending_uploads.push((self.channel_metadata_path.to_string(), &release_metadata));
        pending_uploads.push((self.channel_update_manifest_path.to_string(), &update_manifest));
        for (path, manifest) in self.electron_channel_manifests.iter().chain(&self.electron_handoff_manifests) {
            pending_uploads.push((path.clone(), manifest));
        }
        if let Some((path, feed)) = &self.tauri_channel_feed {
            pending_uploads.push((path.clone(), feed));
        }
        if let Some(badge) = &self.latest_badge {
            pending_uploads.push((LATEST_BADGE_PATH.to_string(), badge));
        }
        for (path, metadata) in pending_uploads.drain(..) {
            let path = path.clone();
            let bytes = ByteStream::from(metadata.to_vec());
            let client = client.clone();
            log::info!("upload started, path={}", &path);
            upload_futures.push(tokio::spawn(async move {
                client
                    .put_object()
                    .bucket("dashql-get")
                    .key(&path)
                    .body(bytes)
                    .content_type(content_type(&path))
                    // Channel pointers (stable.json/latest.json + update manifests) are mutable.
                    // Force revalidation on every load so clients never serve a stale channel
                    // manifest from heuristic browser caching (revalidates cheaply via ETag).
                    .cache_control("no-cache")
                    .send()
                    .await
                    .map_err(|e| (path.clone(), e))
                    .map(|_| path.clone())
            }));
        }

        // Join all uploads
        while let Some(next) = upload_futures.next().await {
            match next {
                Ok(Ok(path)) => {
                    log::info!("upload finished, path={}", &path);
                }
                Ok(Err((path, e))) => {
                    log::error!("upload failed, path={}, error={}", &path, &e);
                    channel_upload_error = Some(e.into());
                }
                Err(e) => {
                    log::error!("failed to join upload task, error={}", &e);
                    channel_upload_error = Some(e.into());
                }
            }
        }
        if let Some(error) = channel_upload_error {
            return Err(error);
        }
        Ok(())
    }
}

fn content_type(path: &str) -> &'static str {
    if path.ends_with(".svg") {
        "image/svg+xml"
    } else if path.ends_with(".yml") {
        "application/yaml"
    } else {
        "application/json"
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git_info::GitVersion;
    use crate::release_version::{build_release_version, read_manifest_version, ReleaseChannel};
    use crate::test_s3::{FakeS3, TempDir};
    use clap::Parser as _;
    use semver::Version;

    #[test]
    fn detects_upload_content_type() {
        assert_eq!(content_type("channels/latest/badge.svg"), "image/svg+xml");
        assert_eq!(content_type("latest-mac.yml"), "application/yaml");
        assert_eq!(content_type("latest.json"), "application/json");
    }

    const IMMUTABLE: &str = "public, max-age=31536000, immutable";
    const ARM64_DMG: &str = "DashQL-arm64.dmg";
    const ARM64_ZIP: &str = "DashQL-arm64.zip";

    /// The artifacts of a release in a directory
    fn release_args(dir: &TempDir, iteration: u32) -> ReleaseArgs {
        let manifest =
            |zip: &str| format!("version: 1.2.3\nfiles:\n  - url: {zip}\n    sha512: abc\npath: {zip}\nsha512: abc\n");
        let git_version =
            GitVersion { description: format!("v1.2.3-{iteration}-gabc1234"), short_hash: "abc1234".to_string() };
        let (version, channel) = if iteration == 0 {
            (Version::new(1, 2, 3), ReleaseChannel::Stable)
        } else {
            (Version::parse(&format!("1.2.4-latest.{iteration}")).unwrap(), ReleaseChannel::Latest)
        };
        ReleaseArgs {
            remote_base_url: "https://get.example".to_string(),
            release_version: build_release_version(version, channel),
            git_repo: GitInfo { version: git_version },
            electron: Some(ElectronArtifacts {
                arm64_dmg: dir.write(ARM64_DMG, b"arm64 dmg"),
                arm64_zip: dir.write(ARM64_ZIP, b"arm64 zip"),
                arm64_zip_blockmap: dir.write("DashQL-arm64.zip.blockmap", b"arm64 blockmap"),
                arm64_update_manifest: dir.write("arm64.yml", manifest(ARM64_ZIP).as_bytes()),
                x64_dmg: dir.write("DashQL-x64.dmg", b"x64 dmg"),
                x64_zip: dir.write("DashQL-x64.zip", b"x64 zip"),
                x64_zip_blockmap: dir.write("DashQL-x64.zip.blockmap", b"x64 blockmap"),
                x64_update_manifest: dir.write("x64.yml", manifest("DashQL-x64.zip").as_bytes()),
            }),
            tauri: None,
        }
    }

    const TAURI_ARCHIVE: &str = "DashQL-1.2.3-universal.app.tar.gz";
    const TAURI_ZIP: &str = "DashQL-1.2.3-universal.zip";

    /// The feed of the Tauri host of a version as package_macos.sh writes it
    fn tauri_feed(version: &str) -> Vec<u8> {
        let feed = serde_json::json!({
            "version": version,
            "pub_date": "2026-11-28T00:00:00Z",
            "platforms": { "darwin-universal": {
                "url": format!("https://get.dashql.app/releases/{version}/DashQL-{version}-universal.app.tar.gz"),
                "signature": "c2lnbmF0dXJl",
            } },
        });
        feed.to_string().into_bytes()
    }

    /// The artifacts of the Tauri host of a version as package_macos.sh writes them, without the handoff
    fn tauri_artifacts(dir: &TempDir, version: &str) -> TauriArtifacts {
        let name = format!("DashQL-{version}-universal");
        dir.write(&format!("{name}.dmg"), b"universal dmg");
        dir.write(&format!("{name}.app.tar.gz"), b"archive");
        dir.write(&format!("{name}.app.tar.gz.sig"), b"c2lnbmF0dXJl\n");
        dir.write(&format!("{name}.zip"), b"zip");
        dir.write("latest.json", &tauri_feed(version));
        TauriArtifacts { dir: dir.path().to_path_buf(), handoff: false }
    }

    #[tokio::test]
    async fn a_release_without_the_handoff_keeps_electron_on_electron() {
        let dir = TempDir::new();
        let mut args = release_args(&dir, 0);
        args.tauri = Some(tauri_artifacts(&dir, "1.2.3"));
        let release = Release::build(args).await.unwrap();
        assert!(release.electron_handoff_manifests.is_empty());
        assert!(!release.file_uploads.keys().any(|key| key.ends_with(".zip") && key.contains("universal")));
        assert_eq!(release.release_metadata.bundles.len(), 2);
        assert!(release.release_metadata.bundles.iter().all(|bundle| !bundle.name.contains("universal")));
    }

    #[tokio::test]
    async fn the_handoff_points_electron_to_the_zip_of_the_tauri_app() {
        let dir = TempDir::new();
        let mut args = release_args(&dir, 0);
        args.tauri = Some(TauriArtifacts { handoff: true, ..tauri_artifacts(&dir, "1.2.3") });
        let release = Release::build(args).await.unwrap();
        assert!(release.file_uploads.contains_key(&format!("releases/1.2.3/{TAURI_ZIP}")));
        let paths: Vec<&str> = release.electron_handoff_manifests.iter().map(|(path, _)| path.as_str()).collect();
        assert_eq!(paths, ["channels/stable/macos/arm64/handoff-mac.yml", "channels/stable/macos/x64/handoff-mac.yml"]);
        let manifest = String::from_utf8(release.electron_handoff_manifests[0].1.clone()).unwrap();
        // The SHA-512 of "zip" in base64, as `shasum -a 512 | xxd -r -p | base64` prints it
        let sha512 = "A5JY2soDJJhmgGhmPv6GEdDq+HBY/XClPIYl3ihyBDSzsovWx0Zygh1Ia3qqCnnyhsAwSsPI8qr1BFKbpXR0tA==";
        let url = format!("https://get.example/releases/1.2.3/{TAURI_ZIP}");
        let date = release.release_metadata.pub_date.to_rfc3339_opts(SecondsFormat::Millis, true);
        assert_eq!(
            manifest,
            format!(
                "version: 1.2.3\nfiles:\n  - url: {url}\n    sha512: {sha512}\n    size: 3\npath: {url}\nsha512: {sha512}\n\
                 releaseDate: '{date}'\nminimumSystemVersion: 25.0.0\n"
            )
        );
        assert_eq!(read_manifest_version(&manifest).unwrap(), Version::new(1, 2, 3));
        assert_eq!(release.release_metadata.bundles.len(), 1);
        let bundle = &release.release_metadata.bundles[0];
        assert_eq!(bundle.name, "DashQL-1.2.3-universal.dmg");
        assert_eq!(bundle.url, "https://get.example/releases/1.2.3/DashQL-1.2.3-universal.dmg");
        assert_eq!(bundle.bundle_type, BundleType::Dmg);
        assert_eq!(
            bundle.targets,
            vec![
                BundleTarget { platform: Platform::Darwin, arch: Architecture::Aarch64 },
                BundleTarget { platform: Platform::Darwin, arch: Architecture::X86_64 },
            ]
        );
        // Older Electron apps must first update to the Electron release that can copy their storage.
        for (_, manifest) in &release.electron_channel_manifests {
            let manifest = std::str::from_utf8(manifest).unwrap();
            assert!(manifest.contains("/macos/"));
            assert!(!manifest.contains("universal"));
        }
    }

    #[tokio::test]
    async fn the_vacuum_keeps_the_release_that_the_published_channels_point_to() {
        let dir = TempDir::new();
        let mut args = release_args(&dir, 0);
        args.tauri = Some(TauriArtifacts { handoff: true, ..tauri_artifacts(&dir, "1.2.3") });
        let release = Release::build(args).await.unwrap();
        let s3 = FakeS3::start().await;
        release.publish(&s3.client()).await.unwrap();
        let published: Vec<String> =
            s3.object_keys().into_iter().filter(|key| key.starts_with("releases/1.2.3/")).collect();
        assert!(published.iter().any(|key| key.ends_with(TAURI_ZIP)));
        // Newer releases that no channel points to, as after a publish of another channel
        s3.put_objects(vec!["releases/2.0.0/metadata.json".into(), "releases/3.0.0/metadata.json".into()]);

        let args = crate::vacuum_command::VacuumArgs::try_parse_from(["vacuum", "--keep-stable", "1"]).unwrap();
        crate::vacuum_command::vacuum_bucket(&s3.client(), &args).await.unwrap();

        let keys = s3.object_keys();
        assert!(published.iter().all(|key| keys.contains(key)));
        assert!(keys.contains(&"releases/3.0.0/metadata.json".to_string()));
        assert!(!keys.contains(&"releases/2.0.0/metadata.json".to_string()));
    }

    #[tokio::test]
    async fn the_handoff_moves_with_the_channel_after_its_zip() {
        let dir = TempDir::new();
        let mut args = release_args(&dir, 4);
        args.tauri = Some(TauriArtifacts { handoff: true, ..tauri_artifacts(&dir, "1.2.4-latest.4") });
        let release = Release::build(args).await.unwrap();
        let s3 = FakeS3::start().await;
        release.publish(&s3.client()).await.unwrap();
        let requests = s3.requests();
        let zip_key = "releases/1.2.4-latest.4/DashQL-1.2.4-latest.4-universal.zip";
        let zip = requests.iter().rposition(|request| request.key == zip_key);
        for arch in ["arm64", "x64"] {
            let key = format!("channels/latest/macos/{arch}/handoff-mac.yml");
            let put = requests.iter().position(|request| request.key == key).unwrap();
            assert!(zip.unwrap() < put);
            assert_eq!(requests[put].headers.get("cache-control").map(String::as_str), Some("no-cache"));
            assert_eq!(requests[put].headers.get("content-type").map(String::as_str), Some("application/yaml"));
        }
        // Electron keeps its own feed beside it, until the apps of the channel updated
        assert!(s3.object("channels/latest/macos/arm64/latest-mac.yml").is_some());
        assert_eq!(s3.object("channels/stable/macos/arm64/handoff-mac.yml"), None);
        let metadata: ReleaseMetadata = serde_json::from_slice(&s3.object("latest.json").unwrap()).unwrap();
        assert_eq!(metadata.bundles.len(), 1);
        assert_eq!(metadata.bundles[0].name, "DashQL-1.2.4-latest.4-universal.dmg");
        assert_eq!(s3.object("stable.json"), None);
    }

    #[tokio::test]
    async fn the_tauri_feed_points_to_its_archive_in_the_release() {
        let dir = TempDir::new();
        let mut args = release_args(&dir, 0);
        args.tauri = Some(tauri_artifacts(&dir, "1.2.3"));
        let release = Release::build(args).await.unwrap();
        for name in ["DashQL-1.2.3-universal.dmg", TAURI_ARCHIVE, &format!("{TAURI_ARCHIVE}.sig")] {
            let key = format!("releases/1.2.3/{name}");
            assert!(release.file_uploads.contains_key(&key), "{key}");
        }
        let (path, feed) = release.tauri_channel_feed.clone().unwrap();
        assert_eq!(path, "channels/stable/macos/latest.json");
        let feed: serde_json::Value = serde_json::from_slice(&feed).unwrap();
        let entry = &feed["platforms"]["darwin-universal"];
        assert_eq!(entry["url"], format!("https://get.example/releases/1.2.3/{TAURI_ARCHIVE}"));
        assert_eq!(entry["signature"], "c2lnbmF0dXJl");
        assert_eq!(feed["version"], "1.2.3");
        // The download links of the website stay with Electron until the handoff
        assert_eq!(release.release_metadata.bundles.len(), 2);
    }

    #[tokio::test]
    async fn refuses_a_tauri_feed_of_another_version_or_signature() {
        let dir = TempDir::new();
        let mut args = release_args(&dir, 0);
        args.tauri = Some(tauri_artifacts(&dir, "1.2.3"));
        dir.write("latest.json", &tauri_feed("1.2.2"));
        let error = Release::build(args).await.unwrap_err();
        assert!(error.to_string().contains("the Tauri feed is of version"), "{error}");

        let mut args = release_args(&dir, 0);
        let tauri = tauri_artifacts(&dir, "1.2.3");
        dir.write(&format!("{TAURI_ARCHIVE}.sig"), b"b3RoZXI=");
        args.tauri = Some(tauri);
        let error = Release::build(args).await.unwrap_err();
        assert!(error.to_string().contains("signature of its archive"), "{error}");

        let mut args = release_args(&dir, 0);
        args.tauri = Some(tauri_artifacts(&dir, "1.2.3"));
        std::fs::remove_file(dir.path().join("DashQL-1.2.3-universal.dmg")).unwrap();
        let error = Release::build(args).await.unwrap_err();
        assert!(error.to_string().contains("missing Tauri artifact"), "{error}");

        let mut args = release_args(&dir, 0);
        args.tauri = Some(TauriArtifacts { handoff: true, ..tauri_artifacts(&dir, "1.2.3") });
        std::fs::remove_file(dir.path().join(TAURI_ZIP)).unwrap();
        let error = Release::build(args).await.unwrap_err();
        assert!(error.to_string().contains("missing Tauri artifact"), "{error}");
    }

    #[tokio::test]
    async fn the_tauri_feed_moves_with_the_channel_after_its_archive() {
        let dir = TempDir::new();
        let mut args = release_args(&dir, 4);
        args.tauri = Some(tauri_artifacts(&dir, "1.2.4-latest.4"));
        let release = Release::build(args).await.unwrap();
        let s3 = FakeS3::start().await;
        release.publish(&s3.client()).await.unwrap();

        let feed = "channels/latest/macos/latest.json";
        assert!(s3.object(feed).is_some());
        assert_eq!(s3.object("channels/stable/macos/latest.json"), None);
        let requests = s3.requests();
        let feed_put = requests.iter().position(|request| request.key == feed).unwrap();
        let archive = "releases/1.2.4-latest.4/DashQL-1.2.4-latest.4-universal.app.tar.gz";
        assert!(requests.iter().rposition(|request| request.key == archive).unwrap() < feed_put);
        assert_eq!(requests[feed_put].headers.get("cache-control").map(String::as_str), Some("no-cache"));
        assert_eq!(requests[feed_put].headers.get("content-type").map(String::as_str), Some("application/json"));
    }

    #[tokio::test]
    async fn a_failed_tauri_upload_leaves_the_channels_alone() {
        let dir = TempDir::new();
        let mut args = release_args(&dir, 0);
        args.tauri = Some(tauri_artifacts(&dir, "1.2.3"));
        let release = Release::build(args).await.unwrap();
        let s3 = FakeS3::start().await;
        s3.deny_upload(&format!("releases/1.2.3/{TAURI_ARCHIVE}"));
        assert!(release.publish(&s3.client()).await.is_err());
        assert!(s3.object_keys().iter().all(|key| !is_channel_pointer(key)), "{:?}", s3.object_keys());
    }

    /// The mutable pointers that clients read to find a release
    fn is_channel_pointer(key: &str) -> bool {
        !key.starts_with("releases/")
    }

    #[tokio::test]
    async fn builds_the_paths_of_a_stable_release() {
        let dir = TempDir::new();
        let release = Release::build(release_args(&dir, 0)).await.unwrap();

        assert_eq!(release.release_metadata.version, Version::new(1, 2, 3));
        assert_eq!(release.release_metadata_path, "releases/1.2.3/metadata.json");
        assert_eq!(release.release_metadata.update_manifest_url, "https://get.example/releases/1.2.3/update.json");
        assert_eq!(release.release_metadata.git_commit_url, "https://github.com/ankoh/dashql/tree/abc1234");
        assert_eq!(release.channel_metadata_path, "stable.json");
        assert_eq!(release.channel_update_manifest_path, "stable-update.json");

        let mut uploads: Vec<&String> = release.file_uploads.keys().collect();
        uploads.sort();
        assert_eq!(
            uploads,
            vec![
                "releases/1.2.3/macos/arm64/DashQL-arm64.dmg",
                "releases/1.2.3/macos/arm64/DashQL-arm64.zip",
                "releases/1.2.3/macos/arm64/DashQL-arm64.zip.blockmap",
                "releases/1.2.3/macos/x64/DashQL-x64.dmg",
                "releases/1.2.3/macos/x64/DashQL-x64.zip",
                "releases/1.2.3/macos/x64/DashQL-x64.zip.blockmap",
            ]
        );
        assert_eq!(
            release.release_metadata.bundles[0].url,
            "https://get.example/releases/1.2.3/macos/arm64/DashQL-arm64.dmg"
        );
        assert_eq!(release.release_metadata.bundles.len(), 2);
        assert_eq!(
            release.release_update_manifest.platforms
                [&BundleTarget { platform: Platform::Darwin, arch: Architecture::Aarch64 }]
                .url,
            "https://get.example/releases/1.2.3/macos/arm64/DashQL-arm64.zip"
        );
        assert_eq!(
            release.release_update_manifest.platforms
                [&BundleTarget { platform: Platform::Darwin, arch: Architecture::X86_64 }]
                .url,
            "https://get.example/releases/1.2.3/macos/x64/DashQL-x64.zip"
        );
    }

    #[tokio::test]
    async fn a_stable_release_leaves_the_latest_channel_alone() {
        let dir = TempDir::new();
        let release = Release::build(release_args(&dir, 0)).await.unwrap();
        let feeds: Vec<&str> = release.electron_channel_manifests.iter().map(|(path, _)| path.as_str()).collect();
        assert_eq!(
            feeds,
            vec!["channels/stable/macos/arm64/latest-mac.yml", "channels/stable/macos/x64/latest-mac.yml",]
        );
        assert_eq!(release.latest_badge, None);
    }

    #[tokio::test]
    async fn a_prerelease_leaves_the_stable_channel_alone() {
        let dir = TempDir::new();
        let release = Release::build(release_args(&dir, 4)).await.unwrap();
        assert_eq!(release.release_metadata.version.to_string(), "1.2.4-latest.4");
        assert_eq!(release.channel_metadata_path, "latest.json");
        assert_eq!(release.channel_update_manifest_path, "latest-update.json");
        assert!(release.electron_channel_manifests.iter().all(|(path, _)| path.starts_with("channels/latest/")));
    }

    #[tokio::test]
    async fn the_electron_feed_points_to_the_versioned_artifacts() {
        let dir = TempDir::new();
        let release = Release::build(release_args(&dir, 0)).await.unwrap();
        let (_, manifest) = &release.electron_channel_manifests[0];
        let manifest = String::from_utf8(manifest.clone()).unwrap();
        let artifact = "https://get.example/releases/1.2.3/macos/arm64/DashQL-arm64.zip";
        assert!(manifest.contains(&format!("  - url: {artifact}\n")), "{manifest}");
        assert!(manifest.contains(&format!("\npath: {artifact}\n")), "{manifest}");
        // The checksums of the file stay valid
        assert_eq!(manifest.matches("sha512: abc").count(), 2);
    }

    #[tokio::test]
    async fn refuses_a_release_with_a_missing_artifact() {
        let dir = TempDir::new();
        let mut args = release_args(&dir, 0);
        args.electron.as_mut().unwrap().x64_zip_blockmap = dir.path().join("missing.blockmap");
        let error = Release::build(args).await.unwrap_err();
        assert!(error.to_string().contains("missing Electron artifact"), "{error}");
    }

    #[tokio::test]
    async fn refuses_a_release_with_a_missing_update_manifest() {
        let dir = TempDir::new();
        let mut args = release_args(&dir, 0);
        args.electron.as_mut().unwrap().arm64_update_manifest = dir.path().join("missing.yml");
        assert!(Release::build(args).await.is_err());
    }

    #[tokio::test]
    async fn publishes_every_file_of_a_release() {
        let dir = TempDir::new();
        let release = Release::build(release_args(&dir, 0)).await.unwrap();
        let s3 = FakeS3::start().await;
        release.publish(&s3.client()).await.unwrap();

        // The files of the release (the build test lists them), its metadata and the pointers of its channel
        let keys = s3.object_keys();
        for key in release.file_uploads.keys() {
            assert!(keys.contains(key), "{key}: {keys:?}");
        }
        for key in [
            release.release_metadata_path.as_str(),
            release.channel_metadata_path,
            release.channel_update_manifest_path,
            "channels/stable/macos/arm64/latest-mac.yml",
        ] {
            assert!(keys.iter().any(|k| k == key), "{key}: {keys:?}");
        }
        assert_eq!(s3.object("releases/1.2.3/macos/arm64/DashQL-arm64.dmg").unwrap(), b"arm64 dmg");
        let pointer: serde_json::Value = serde_json::from_slice(&s3.object("stable.json").unwrap()).unwrap();
        assert_eq!(pointer["version"], "1.2.3");
        assert_eq!(s3.object("stable.json"), s3.object("releases/1.2.3/metadata.json"));
        assert_eq!(s3.object("stable-update.json"), s3.object("releases/1.2.3/update.json"));
    }

    #[tokio::test]
    async fn a_prerelease_moves_the_latest_channel_and_its_badge() {
        let dir = TempDir::new();
        let release = Release::build(release_args(&dir, 4)).await.unwrap();
        let s3 = FakeS3::start().await;
        release.publish(&s3.client()).await.unwrap();

        let pointers: Vec<String> = s3.object_keys().into_iter().filter(|key| is_channel_pointer(key)).collect();
        assert_eq!(
            pointers,
            vec![
                "channels/latest/badge.svg",
                "channels/latest/macos/arm64/latest-mac.yml",
                "channels/latest/macos/x64/latest-mac.yml",
                "latest-update.json",
                "latest.json",
            ]
        );
        let badge = s3.requests().into_iter().find(|request| request.key == "channels/latest/badge.svg").unwrap();
        assert_eq!(badge.headers.get("cache-control").map(String::as_str), Some("no-cache"));
        assert_eq!(badge.headers.get("content-type").map(String::as_str), Some("image/svg+xml"));
    }

    /// A release of the channel dev: the Tauri host only, DashQL Dev
    fn dev_release_args(dir: &TempDir) -> ReleaseArgs {
        let version = Version::parse("1.2.4-dev.4.gabc1234").unwrap();
        ReleaseArgs {
            electron: None,
            release_version: build_release_version(version, ReleaseChannel::Dev),
            tauri: Some(tauri_artifacts(dir, "1.2.4-dev.4.gabc1234")),
            ..release_args(dir, 4)
        }
    }

    #[tokio::test]
    async fn a_dev_release_moves_only_the_dev_channel_with_the_tauri_app() {
        let dir = TempDir::new();
        let release = Release::build(dev_release_args(&dir)).await.unwrap();
        assert!(release.electron_channel_manifests.is_empty());
        assert_eq!(release.latest_badge, None);
        let s3 = FakeS3::start().await;
        release.publish(&s3.client()).await.unwrap();

        let pointers: Vec<String> = s3.object_keys().into_iter().filter(|key| is_channel_pointer(key)).collect();
        assert_eq!(pointers, vec!["channels/dev/macos/latest.json", "dev-update.json", "dev.json"]);
        let mut releases: Vec<String> = s3.object_keys().into_iter().filter(|key| !is_channel_pointer(key)).collect();
        releases.sort();
        let name = "DashQL-1.2.4-dev.4.gabc1234-universal";
        assert_eq!(
            releases,
            vec![
                format!("releases/1.2.4-dev.4.gabc1234/{name}.app.tar.gz"),
                format!("releases/1.2.4-dev.4.gabc1234/{name}.app.tar.gz.sig"),
                format!("releases/1.2.4-dev.4.gabc1234/{name}.dmg"),
                "releases/1.2.4-dev.4.gabc1234/metadata.json".to_string(),
                "releases/1.2.4-dev.4.gabc1234/update.json".to_string(),
            ]
        );
        // The download links offer DashQL Dev
        let metadata: ReleaseMetadata = serde_json::from_slice(&s3.object("dev.json").unwrap()).unwrap();
        assert_eq!(metadata.bundles.len(), 1);
        assert_eq!(metadata.bundles[0].name, format!("{name}.dmg"));
    }

    #[tokio::test]
    async fn refuses_a_release_without_artifacts() {
        let dir = TempDir::new();
        let args = ReleaseArgs { tauri: None, ..dev_release_args(&dir) };
        let error = Release::build(args).await.unwrap_err();
        assert!(error.to_string().contains("needs the artifacts"), "{error}");
    }

    #[tokio::test]
    async fn moves_the_channel_pointers_only_after_every_immutable_file() {
        let dir = TempDir::new();
        let release = Release::build(release_args(&dir, 0)).await.unwrap();
        let s3 = FakeS3::start().await;
        release.publish(&s3.client()).await.unwrap();

        let requests = s3.requests();
        let first_pointer = requests.iter().position(|request| is_channel_pointer(&request.key)).unwrap();
        assert!(requests[first_pointer..].iter().all(|request| is_channel_pointer(&request.key)));
    }

    #[tokio::test]
    async fn caches_versioned_files_forever_and_revalidates_pointers() {
        let dir = TempDir::new();
        let release = Release::build(release_args(&dir, 0)).await.unwrap();
        let s3 = FakeS3::start().await;
        release.publish(&s3.client()).await.unwrap();

        let header = |key: &str, name: &str| {
            s3.requests()
                .iter()
                .find(|request| {
                    request.key == key && (request.method == "PUT" || request.query.contains_key("uploads"))
                })
                .and_then(|request| request.headers.get(name).cloned())
        };
        for key in ["releases/1.2.3/metadata.json", "releases/1.2.3/macos/arm64/DashQL-arm64.dmg"] {
            assert_eq!(header(key, "cache-control").as_deref(), Some(IMMUTABLE), "{key}");
        }
        for key in ["stable.json", "stable-update.json", "channels/stable/macos/x64/latest-mac.yml"] {
            assert_eq!(header(key, "cache-control").as_deref(), Some("no-cache"), "{key}");
        }
        assert_eq!(
            header("channels/stable/macos/x64/latest-mac.yml", "content-type").as_deref(),
            Some("application/yaml")
        );
        assert_eq!(header("stable.json", "content-type").as_deref(), Some("application/json"));
    }

    #[tokio::test]
    async fn a_failed_artifact_upload_leaves_the_channels_alone() {
        let dir = TempDir::new();
        let release = Release::build(release_args(&dir, 0)).await.unwrap();
        let s3 = FakeS3::start().await;
        s3.deny_upload("releases/1.2.3/macos/x64/DashQL-x64.zip");
        assert!(release.publish(&s3.client()).await.is_err());
        assert!(s3.object_keys().iter().all(|key| !is_channel_pointer(key)), "{:?}", s3.object_keys());
        assert_eq!(s3.object("releases/1.2.3/metadata.json"), None);
    }

    #[tokio::test]
    async fn a_failed_metadata_upload_leaves_the_channels_alone() {
        let dir = TempDir::new();
        let release = Release::build(release_args(&dir, 0)).await.unwrap();
        let s3 = FakeS3::start().await;
        s3.deny_upload("releases/1.2.3/update.json");
        assert!(release.publish(&s3.client()).await.is_err());
        assert!(s3.object_keys().iter().all(|key| !is_channel_pointer(key)), "{:?}", s3.object_keys());
    }

    #[tokio::test]
    async fn reports_a_failed_channel_upload_after_trying_the_others() {
        let dir = TempDir::new();
        let release = Release::build(release_args(&dir, 0)).await.unwrap();
        let s3 = FakeS3::start().await;
        s3.deny_upload("stable-update.json");
        assert!(release.publish(&s3.client()).await.is_err());
        assert!(s3.object("stable.json").is_some());
        assert_eq!(s3.object("stable-update.json"), None);
    }

    #[tokio::test]
    async fn uploads_large_artifacts_in_parts_of_five_megabytes() {
        let s3 = FakeS3::start().await;
        let dir = TempDir::new();
        let content = vec![7u8; 5 * 1024 * 1024 + 1];
        let path = dir.write("large.dmg", &content);
        multipart_upload(&s3.client(), &path, "releases/1.2.3/large.dmg").await.unwrap();

        let parts: Vec<(String, usize)> = s3
            .requests()
            .iter()
            .filter(|request| request.query.contains_key("partNumber"))
            .map(|request| (request.query["partNumber"].clone(), request.body.len()))
            .collect();
        assert_eq!(parts, vec![("1".to_string(), 5 * 1024 * 1024), ("2".to_string(), 1)]);
        assert_eq!(s3.object("releases/1.2.3/large.dmg").unwrap(), content);
    }

    #[tokio::test]
    async fn fails_for_an_artifact_that_vanished() {
        let s3 = FakeS3::start().await;
        let dir = TempDir::new();
        assert!(multipart_upload(&s3.client(), &dir.path().join("gone.dmg"), "releases/gone.dmg").await.is_err());
        assert_eq!(s3.object("releases/gone.dmg"), None);
    }
}

async fn multipart_upload(client: &aws_sdk_s3::Client, source_path: &PathBuf, remote_path: &str) -> anyhow::Result<()> {
    // Create multipart upload
    let create_upload = client
        .create_multipart_upload()
        .bucket("dashql-get")
        .key(remote_path)
        .content_type("application/octet-stream")
        .cache_control("public, max-age=31536000, immutable")
        .send()
        .await?;
    let upload_id = create_upload.upload_id().unwrap();

    // Read file in chunks
    let file = std::fs::File::open(source_path)?;
    let mut reader = std::io::BufReader::new(file);
    let mut part_number = 1;
    let mut parts = Vec::new();
    let mut buffer = vec![0; 5 * 1024 * 1024]; // 5MB chunks

    loop {
        let bytes_read = reader.read(&mut buffer)?;
        if bytes_read == 0 {
            break;
        }

        let part = client
            .upload_part()
            .bucket("dashql-get")
            .key(remote_path)
            .upload_id(upload_id)
            .part_number(part_number)
            .body(ByteStream::from(buffer[..bytes_read].to_vec()))
            .send()
            .await?;

        parts.push(
            aws_sdk_s3::types::CompletedPart::builder().part_number(part_number).e_tag(part.e_tag().unwrap()).build(),
        );

        part_number += 1;
    }

    // Complete multipart upload
    client
        .complete_multipart_upload()
        .bucket("dashql-get")
        .key(remote_path)
        .upload_id(upload_id)
        .multipart_upload(aws_sdk_s3::types::CompletedMultipartUpload::builder().set_parts(Some(parts)).build())
        .send()
        .await?;

    Ok(())
}
