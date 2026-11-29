use anyhow::Result;
use clap::Parser;
use semver::Version;
use std::collections::{BTreeSet, HashMap};

use crate::release_version::{channel_of, ReleaseChannel};
use crate::remote_access::RemoteAccess;

/// Delete all but the most recently published release versions of each channel from R2
#[derive(Parser, Debug)]
pub struct VacuumArgs {
    /// List the objects to delete without deleting them
    #[arg(long, required = false, default_value = "false")]
    dry_run: bool,
    /// The number of versions of the channel latest to keep
    #[arg(long, required = false, default_value_t = 10)]
    keep_latest: usize,
    /// The number of versions of the channel stable to keep
    #[arg(long, required = false, default_value_t = 100)]
    keep_stable: usize,
    /// The number of versions of the channel dev to keep
    #[arg(long, required = false, default_value_t = 10)]
    keep_dev: usize,
}

impl VacuumArgs {
    fn keep(&self, channel: ReleaseChannel) -> usize {
        match channel {
            ReleaseChannel::Stable => self.keep_stable,
            ReleaseChannel::Latest => self.keep_latest,
            ReleaseChannel::Dev => self.keep_dev,
        }
    }
}

/// An object of the bucket and when it was written, in seconds since the epoch
#[derive(Clone, Debug)]
pub(crate) struct ListedObject {
    pub key: String,
    pub modified: i64,
}

/// A version and when it was published, the newest write of its objects
#[derive(Clone, Debug, PartialEq, Eq)]
struct Published {
    version: Version,
    modified: i64,
}

/// The versions to keep and to delete, the most recently published ones are kept. The pointer dev can move to any
/// commit, its versions are not ordered by time; on main and on the tags the newest is also the greatest. Versions that
/// were published at the same time keep the order of semver
fn retained_versions(mut versions: Vec<Published>, keep: usize) -> (Vec<Version>, Vec<Version>) {
    versions.sort_by(|a, b| b.modified.cmp(&a.modified).then_with(|| b.version.cmp(&a.version)));
    let versions: Vec<Version> = versions.into_iter().map(|published| published.version).collect();
    let (kept, deleted) = versions.split_at(keep.min(versions.len()));
    (kept.to_vec(), deleted.to_vec())
}

pub async fn vacuum(args: VacuumArgs) -> Result<()> {
    // Is a dry-run?
    if args.dry_run {
        log::info!("DRY RUN, no persistent changes will be made");
    }

    // Check R2 credentials
    let remote_access = RemoteAccess::from_env()?;
    log::info!("r2 bucket: **** (from environment)");
    log::info!("r2 access key id: **** (from environment)");
    log::info!("r2 secret access key: **** (from environment)");

    vacuum_bucket(&remote_access.r2_client(), &args).await
}

/// The versions that a file of a channel points to, every `releases/<version>/` in its text. The pointers are YAML
/// (`latest-mac.yml`, `handoff-mac.yml`) and JSON (`latest.json`, the metadata), so they are read as text: a match
/// too many only keeps a version longer.
fn referenced_versions(content: &str) -> BTreeSet<Version> {
    content
        .match_indices("releases/")
        .filter_map(|(start, prefix)| {
            let rest = &content[start + prefix.len()..];
            let end = rest.find('/')?;
            Version::parse(&rest[..end]).ok()
        })
        .collect()
}

/// The objects of the versions that are not among the most recently published ones of their channel.
/// The channels are retained separately, keys without a version are never expired. The versions that a channel points
/// to are kept beside the newest ones: when Electron is no longer built, `latest-mac.yml` keeps pointing at the last
/// Electron release, which the apps before the handoff still update to.
fn expired_objects(objects: &[ListedObject], args: &VacuumArgs, pinned: &BTreeSet<Version>) -> Vec<String> {
    let mut versions: HashMap<Version, (i64, Vec<String>)> = HashMap::new();
    for object in objects {
        let relative = object.key.strip_prefix("releases/").unwrap_or(&object.key);
        let version_text = &relative[..relative.find('/').unwrap_or(relative.len())];
        let Ok(version) = semver::Version::parse(version_text) else { continue };
        if pinned.contains(&version) {
            continue;
        }
        let (modified, keys) = versions.entry(version).or_insert((i64::MIN, Vec::new()));
        *modified = (*modified).max(object.modified);
        keys.push(object.key.clone());
    }

    let mut expired = Vec::new();
    for channel in [ReleaseChannel::Stable, ReleaseChannel::Latest, ReleaseChannel::Dev] {
        let published = versions
            .iter()
            .filter(|(version, _)| channel_of(version) == channel)
            .map(|(version, (modified, _))| Published { version: version.clone(), modified: *modified })
            .collect();
        let (kept, deleted) = retained_versions(published, args.keep(channel));
        log::info!("keep {} versions: {:?}", channel, kept);
        log::info!("delete {} versions: {:?}", channel, deleted);
        expired.extend(deleted.iter().flat_map(|version| versions[version].1.iter().cloned()));
    }
    expired
}

/// List every object below a prefix
async fn list_objects(client: &aws_sdk_s3::Client, prefix: &str) -> Result<Vec<ListedObject>> {
    let mut objects = Vec::new();
    let mut continuation_token: Option<String> = None;
    loop {
        let results = client
            .list_objects_v2()
            .bucket("dashql-get")
            .prefix(prefix)
            .set_continuation_token(continuation_token)
            .send()
            .await?;
        objects.extend(results.contents().iter().filter_map(|entry| {
            let modified = entry.last_modified().map_or(0, |modified| modified.secs());
            entry.key().map(|key| ListedObject { key: key.to_owned(), modified })
        }));
        continuation_token = results.next_continuation_token().map(str::to_owned);
        if continuation_token.is_none() {
            break;
        }
    }
    Ok(objects)
}

/// The versions that the files of the channels point to. A file that can't be read fails the vacuum, before anything
/// is deleted.
async fn pinned_versions(client: &aws_sdk_s3::Client) -> Result<BTreeSet<Version>> {
    let mut pinned = BTreeSet::new();
    for ListedObject { key, .. } in list_objects(client, "channels/").await? {
        let object = client.get_object().bucket("dashql-get").key(&key).send().await?;
        let bytes = object.body.collect().await?.into_bytes();
        pinned.extend(referenced_versions(&String::from_utf8_lossy(&bytes)));
    }
    Ok(pinned)
}

pub(crate) async fn vacuum_bucket(client: &aws_sdk_s3::Client, args: &VacuumArgs) -> Result<()> {
    let pinned = pinned_versions(client).await?;
    log::info!("versions the channels point to: {:?}", pinned);
    let objects = list_objects(client, "releases/").await?;
    let expired = expired_objects(&objects, args, &pinned);
    log::info!("delete objects: {:?}", expired);

    if !args.dry_run {
        for chunk in expired.chunks(1000) {
            let objects = chunk
                .iter()
                .map(|key| aws_sdk_s3::types::ObjectIdentifier::builder().key(key).build())
                .collect::<Result<Vec<_>, _>>()?;
            let objects = aws_sdk_s3::types::Delete::builder().set_objects(Some(objects)).build()?;
            let result = client.delete_objects().bucket("dashql-get").delete(objects).send().await?;
            if !result.errors().is_empty() {
                return Err(anyhow::anyhow!("R2 failed to delete objects: {:?}", result.errors()));
            }
            log::info!("deleted {} objects", chunk.len());
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_s3::{FakeS3, ENV_LOCK};

    const R2_ENV: [&str; 3] =
        ["DASHQL_GET_R2_ENDPOINT", "DASHQL_GET_R2_ACCESS_KEY_ID", "DASHQL_GET_R2_SECRET_ACCESS_KEY"];

    fn keys(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| value.to_string()).collect()
    }

    /// The objects of the versions, one metadata file and one artifact per version
    fn objects_of(versions: &[&str]) -> Vec<String> {
        versions
            .iter()
            .flat_map(|version| {
                [format!("releases/{version}/metadata.json"), format!("releases/{version}/macos/arm64/DashQL.dmg")]
            })
            .collect()
    }

    /// The retention of the tests, the same for the prerelease channels latest and dev
    fn args(keep_prerelease: usize, keep_stable: usize, dry_run: bool) -> VacuumArgs {
        VacuumArgs { dry_run, keep_latest: keep_prerelease, keep_stable, keep_dev: keep_prerelease }
    }

    /// Objects that were all published at the same time
    fn untimed(keys: Vec<String>) -> Vec<ListedObject> {
        keys.into_iter().map(|key| ListedObject { key, modified: 0 }).collect()
    }

    fn published(version: &str, modified: i64) -> Published {
        Published { version: Version::parse(version).unwrap(), modified }
    }

    fn sorted(mut values: Vec<String>) -> Vec<String> {
        values.sort();
        values
    }

    #[test]
    fn retention_keeps_the_most_recently_published_versions() {
        // The pointer dev moved back to an older commit: the version published last stays, not the greatest
        let versions =
            vec![published("1.0.0-dev.3.gccc", 1), published("1.0.0-dev.2.gbbb", 2), published("1.0.0-dev.1.gaaa", 3)];
        let (keep, delete) = retained_versions(versions, 2);
        assert_eq!(
            keep,
            vec![Version::parse("1.0.0-dev.1.gaaa").unwrap(), Version::parse("1.0.0-dev.2.gbbb").unwrap()]
        );
        assert_eq!(delete, vec![Version::parse("1.0.0-dev.3.gccc").unwrap()]);
    }

    #[test]
    fn retention_of_versions_published_at_once_compares_them_as_numbers_not_as_text() {
        let versions = vec![published("1.9.0", 0), published("1.10.0", 0), published("1.2.0", 0)];
        let (keep, delete) = retained_versions(versions, 1);
        assert_eq!(keep, vec![Version::parse("1.10.0").unwrap()]);
        assert_eq!(delete.len(), 2);

        let objects = untimed(keys(&["releases/1.0.0-latest.9.ga/a", "releases/1.0.0-latest.10.gb/a"]));
        assert_eq!(
            expired_objects(&objects, &args(1, 1, false), &BTreeSet::new()),
            keys(&["releases/1.0.0-latest.9.ga/a"])
        );
    }

    #[test]
    fn retention_keeps_everything_with_fewer_versions_than_allowed() {
        let (keep, delete) = retained_versions(vec![published("1.0.0", 0)], 10);
        assert_eq!(keep.len(), 1);
        assert!(delete.is_empty());
    }

    #[test]
    fn a_version_was_published_with_its_newest_object() {
        // 1.0.0 got its metadata after the artifacts of 2.0.0, a re-run of its publish
        let objects = vec![
            ListedObject { key: "releases/1.0.0/a.dmg".into(), modified: 1 },
            ListedObject { key: "releases/2.0.0/a.dmg".into(), modified: 2 },
            ListedObject { key: "releases/1.0.0/metadata.json".into(), modified: 3 },
        ];
        assert_eq!(expired_objects(&objects, &args(1, 1, false), &BTreeSet::new()), keys(&["releases/2.0.0/a.dmg"]));
    }

    #[test]
    fn expires_every_object_of_a_version() {
        let expired = expired_objects(&untimed(objects_of(&["1.0.0", "2.0.0"])), &args(10, 1, false), &BTreeSet::new());
        assert_eq!(sorted(expired), sorted(objects_of(&["1.0.0"])));
    }

    #[test]
    fn retains_the_channels_separately() {
        // The prereleases are newer than every stable version, they must not push the stable versions out, and the
        // builds of dev not those of main
        let objects = untimed(objects_of(&[
            "1.0.0",
            "1.1.0",
            "1.1.1-latest.1.ga",
            "1.1.1-latest.2.gb",
            "1.1.1-dev.7.gc",
            "1.1.1-dev.8.gd",
            "1.1.1-dev.9.ge",
        ]));
        let retention =
            |keep_stable, keep_latest, keep_dev| VacuumArgs { dry_run: false, keep_stable, keep_latest, keep_dev };
        assert_eq!(
            sorted(expired_objects(&objects, &retention(2, 1, 2), &BTreeSet::new())),
            sorted(objects_of(&["1.1.1-latest.1.ga", "1.1.1-dev.7.gc"]))
        );
        assert_eq!(
            sorted(expired_objects(&objects, &retention(1, 2, 3), &BTreeSet::new())),
            sorted(objects_of(&["1.0.0"]))
        );
    }

    #[test]
    fn never_expires_keys_without_a_version() {
        let objects =
            keys(&["releases/notes.txt", "releases/latest/metadata.json", "releases/1.0/metadata.json", "stable.json"]);
        assert_eq!(expired_objects(&untimed(objects), &args(0, 0, false), &BTreeSet::new()), Vec::<String>::new());
    }

    #[test]
    fn parses_the_arguments_of_the_publish_workflow() {
        let parsed =
            VacuumArgs::try_parse_from(["vacuum", "--keep-stable", "100", "--keep-latest", "10", "--keep-dev", "5"])
                .unwrap();
        assert!(!parsed.dry_run);
        assert_eq!((parsed.keep_stable, parsed.keep_latest, parsed.keep_dev), (100, 10, 5));
    }

    #[test]
    fn dry_run_is_a_flag_and_retention_has_defaults() {
        let parsed = VacuumArgs::try_parse_from(["vacuum", "--dry-run"]).unwrap();
        assert!(parsed.dry_run);
        assert_eq!((parsed.keep_stable, parsed.keep_latest, parsed.keep_dev), (100, 10, 10));
        assert!(!VacuumArgs::try_parse_from(["vacuum"]).unwrap().dry_run);
    }

    #[tokio::test]
    async fn deletes_only_the_expired_objects_of_the_bucket() {
        let s3 = FakeS3::start().await;
        s3.put_objects(objects_of(&["1.0.0", "2.0.0", "2.0.1-dev.1", "2.0.1-dev.2"]));
        s3.put_objects(keys(&[
            "stable.json",
            "latest.json",
            "channels/stable/macos/arm64/latest-mac.yml",
            "releases/notes.txt",
        ]));

        vacuum_bucket(&s3.client(), &args(1, 1, false)).await.unwrap();

        let mut expected = objects_of(&["2.0.0", "2.0.1-dev.2"]);
        expected.extend(keys(&[
            "stable.json",
            "latest.json",
            "channels/stable/macos/arm64/latest-mac.yml",
            "releases/notes.txt",
        ]));
        assert_eq!(s3.object_keys(), sorted(expected));
    }

    #[tokio::test]
    async fn keeps_the_dev_releases_published_last_whatever_their_versions() {
        // dev went to b, back to a, then to the older c: the feed points to c, b and a were published after d
        let s3 = FakeS3::start().await;
        s3.put_objects(objects_of(&["1.0.0-dev.9.gd", "1.0.0-dev.5.gb", "1.0.0-dev.4.ga", "1.0.0-dev.2.gc"]));
        let feed = r#"{"platforms": {"darwin-universal": {"url": "https://get.dashql.app/releases/1.0.0-dev.2.gc/a.tar.gz"}}}"#;
        s3.put_object("channels/dev/macos/latest.json", feed.as_bytes());

        vacuum_bucket(&s3.client(), &args(2, 1, false)).await.unwrap();

        let mut expected = objects_of(&["1.0.0-dev.2.gc", "1.0.0-dev.4.ga", "1.0.0-dev.5.gb"]);
        expected.push("channels/dev/macos/latest.json".into());
        assert_eq!(s3.object_keys(), sorted(expected));
    }

    #[tokio::test]
    async fn only_reads_the_releases_and_the_channels() {
        let s3 = FakeS3::start().await;
        s3.put_object("channels/latest/macos/latest.json", b"{}");
        s3.put_objects(keys(&["stable.json", "releases/1.0.0/metadata.json"]));
        vacuum_bucket(&s3.client(), &args(1, 1, false)).await.unwrap();
        let requests = s3.requests();
        let prefixes: Vec<&str> =
            requests.iter().filter_map(|request| request.query.get("prefix")).map(String::as_str).collect();
        assert_eq!(prefixes, ["channels/", "releases/"]);
        let reads: Vec<&str> =
            requests.iter().filter(|request| !request.key.is_empty()).map(|r| r.key.as_str()).collect();
        assert_eq!(reads, ["channels/latest/macos/latest.json"]);
    }

    #[test]
    fn finds_the_versions_in_the_pointers() {
        let yaml = "version: 1.0.0-dev.7\nfiles:\n  - url: https://get.dashql.app/releases/1.0.0-dev.7/macos/arm64/DashQL.zip\n\
                    path: https://get.dashql.app/releases/1.0.0-dev.7/macos/arm64/DashQL.zip\n";
        assert_eq!(referenced_versions(yaml), BTreeSet::from([Version::parse("1.0.0-dev.7").unwrap()]));
        let json = r#"{"url": "https://get.dashql.app/releases/2.0.0/DashQL-2.0.0-universal.app.tar.gz",
                       "update_manifest_url": "https://get.dashql.app/releases/1.9.0/update.json"}"#;
        assert_eq!(referenced_versions(json), BTreeSet::from([Version::new(1, 9, 0), Version::new(2, 0, 0)]));
        assert!(referenced_versions("releases/latest/x releases/1.0/x releases/2.0.0 releases/").is_empty());
    }

    #[tokio::test]
    async fn keeps_the_last_electron_release_that_a_channel_points_to() {
        // After Electron: latest-mac.yml stays at dev.1, the Tauri releases go on. The apps before the handoff still
        // update to dev.1, its folder must stay however many releases follow.
        let s3 = FakeS3::start().await;
        let versions: Vec<String> = (1..=12).map(|n| format!("1.0.0-dev.{n}")).collect();
        let versions: Vec<&str> = versions.iter().map(String::as_str).collect();
        s3.put_objects(objects_of(&versions));
        let electron =
            "version: 1.0.0-dev.1\npath: https://get.dashql.app/releases/1.0.0-dev.1/macos/arm64/DashQL.zip\n";
        s3.put_object("channels/latest/macos/arm64/latest-mac.yml", electron.as_bytes());
        let tauri =
            r#"{"platforms": {"darwin-universal": {"url": "https://get.dashql.app/releases/1.0.0-dev.12/a.tar.gz"}}}"#;
        s3.put_object("channels/latest/macos/latest.json", tauri.as_bytes());

        vacuum_bucket(&s3.client(), &args(2, 2, false)).await.unwrap();

        // The pinned versions come on top of the two newest ones that no channel points to
        let mut expected = objects_of(&["1.0.0-dev.1", "1.0.0-dev.10", "1.0.0-dev.11", "1.0.0-dev.12"]);
        expected.extend(keys(&["channels/latest/macos/arm64/latest-mac.yml", "channels/latest/macos/latest.json"]));
        assert_eq!(s3.object_keys(), sorted(expected));
    }

    #[tokio::test]
    async fn deletes_nothing_when_a_channel_cannot_be_read() {
        let s3 = FakeS3::start().await;
        s3.put_objects(objects_of(&["1.0.0", "2.0.0"]));
        s3.put_object("channels/stable/macos/arm64/latest-mac.yml", b"releases/1.0.0/");
        s3.deny_read("channels/stable/macos/arm64/latest-mac.yml");
        assert!(vacuum_bucket(&s3.client(), &args(0, 0, false)).await.is_err());
        assert_eq!(s3.object_keys().len(), 5);
    }

    #[tokio::test]
    async fn dry_run_lists_but_deletes_nothing() {
        let s3 = FakeS3::start().await;
        s3.put_objects(objects_of(&["1.0.0", "2.0.0"]));
        vacuum_bucket(&s3.client(), &args(0, 0, true)).await.unwrap();
        assert_eq!(s3.object_keys(), sorted(objects_of(&["1.0.0", "2.0.0"])));
        assert!(s3.requests().iter().all(|request| request.method == "GET"));
    }

    #[tokio::test]
    async fn sees_the_newest_versions_on_later_pages() {
        // A version on the last page decides what expires, stopping early would delete the newest kept version
        let s3 = FakeS3::start().await;
        s3.set_page_size(3);
        s3.put_objects(objects_of(&["1.0.0", "1.0.1", "1.0.2", "1.0.3", "1.0.4"]));
        vacuum_bucket(&s3.client(), &args(1, 1, false)).await.unwrap();
        assert_eq!(s3.object_keys(), sorted(objects_of(&["1.0.4"])));
        assert!(s3.requests().iter().filter(|request| request.method == "GET").count() > 1);
    }

    #[tokio::test]
    async fn deletes_in_batches_of_a_thousand_objects() {
        let s3 = FakeS3::start().await;
        s3.set_page_size(1000);
        let mut objects: Vec<String> = (0..2500).map(|i| format!("releases/1.0.0/file{i}")).collect();
        objects.extend(keys(&["releases/2.0.0/metadata.json"]));
        s3.put_objects(objects);

        vacuum_bucket(&s3.client(), &args(0, 1, false)).await.unwrap();

        assert_eq!(s3.object_keys(), keys(&["releases/2.0.0/metadata.json"]));
        let batches: Vec<usize> = s3
            .requests()
            .iter()
            .filter(|request| request.method == "POST")
            .map(|request| String::from_utf8_lossy(&request.body).matches("<Key>").count())
            .collect();
        assert_eq!(batches, vec![1000, 1000, 500]);
    }

    #[tokio::test]
    async fn deletes_nothing_when_the_listing_fails() {
        let s3 = FakeS3::start().await;
        s3.put_objects(objects_of(&["1.0.0", "2.0.0"]));
        s3.deny_listing();
        assert!(vacuum_bucket(&s3.client(), &args(0, 0, false)).await.is_err());
        assert_eq!(s3.object_keys(), sorted(objects_of(&["1.0.0", "2.0.0"])));
    }

    #[tokio::test]
    async fn reports_objects_that_could_not_be_deleted() {
        let s3 = FakeS3::start().await;
        s3.put_objects(objects_of(&["1.0.0", "2.0.0"]));
        s3.keep_object("releases/1.0.0/metadata.json");
        let error = vacuum_bucket(&s3.client(), &args(0, 1, false)).await.unwrap_err();
        assert!(error.to_string().contains("failed to delete"), "{error}");
    }

    #[tokio::test]
    async fn stops_at_the_first_failed_batch() {
        let s3 = FakeS3::start().await;
        s3.set_page_size(1000);
        s3.put_objects((0..1500).map(|i| format!("releases/1.0.0/file{i:04}")).collect());
        s3.deny_deletes();
        assert!(vacuum_bucket(&s3.client(), &args(0, 0, false)).await.is_err());
        assert_eq!(s3.requests().iter().filter(|request| request.method == "POST").count(), 1);
        assert_eq!(s3.object_keys().len(), 1500);
    }

    #[tokio::test]
    async fn the_command_reads_the_bucket_from_the_environment() {
        let _guard = ENV_LOCK.lock().await;
        let s3 = FakeS3::start().await;
        s3.put_objects(objects_of(&["1.0.0", "2.0.0"]));
        std::env::set_var(R2_ENV[0], s3.endpoint());
        std::env::set_var(R2_ENV[1], "key");
        std::env::set_var(R2_ENV[2], "secret");
        vacuum(args(0, 1, false)).await.unwrap();
        assert_eq!(s3.object_keys(), sorted(objects_of(&["2.0.0"])));
        vacuum(args(0, 0, true)).await.unwrap();
        assert_eq!(s3.object_keys(), sorted(objects_of(&["2.0.0"])));
    }

    #[tokio::test]
    async fn the_command_needs_credentials() {
        let _guard = ENV_LOCK.lock().await;
        for name in R2_ENV {
            std::env::remove_var(name);
        }
        let error = vacuum(args(0, 0, false)).await.unwrap_err();
        assert!(error.to_string().contains("DASHQL_GET_R2_ENDPOINT"), "{error}");
    }
}
