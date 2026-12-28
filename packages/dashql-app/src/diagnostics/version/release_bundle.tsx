import * as React from 'react';

import { classNames } from '@akohn/dashql-react/dom/classnames';
import { Button, ButtonSize } from '@akohn/dashql-react/components/button';
import { ReleaseChannel, ReleaseManifest } from '../../host/version/web_version_check.js';
import { useLogger } from '../../host/logger_provider.js';
import { useVersionCheck } from '../../host/version/version_check.js';

import * as styles from './release_bundle.module.css';
import { Result, RESULT_OK } from '../../utils/result.js';

interface ReleaseBundleProps {
    name: string;
    channel: ReleaseChannel;
    pubDate: Date;
    url: URL;
    version: string;
}
const ReleaseBundle: React.FC<ReleaseBundleProps> = (props: ReleaseBundleProps) => {
    const logger = useLogger();
    return (
        <React.Fragment>
            <div className={styles.native_app_platform_bundle_name}>
                {props.name}
            </div>
            <div className={styles.native_app_platform_bundle_version}>
                {props.version}
            </div>
            <div className={styles.native_app_platform_bundle_channel}>
                <div className={styles.native_app_platform_bundle_channel_text}>
                    {props.channel}
                </div>
            </div>
            <div className={styles.native_app_platform_bundle_download}>
                <Button size={ButtonSize.Small} onClick={() => {
                    logger.info("Prompting user to download", { "name": props.name, "version": props.version });
                    const link = document.createElement('a');
                    link.href = props.url.toString();
                    link.download = props.name;
                    link.click();
                }}>Download</Button>
            </div>
        </React.Fragment>
    );
}

interface ReleaseBundlesProps {
    className?: string;
}

export const ReleaseBundles: React.FC<ReleaseBundlesProps> = (props: ReleaseBundlesProps) => {
    const { stable, latest, dev } = useVersionCheck();
    const stableReleaseManifest = stable.release;
    const latestReleaseManifest = latest.release;
    const devReleaseManifest = dev.release;

    // We'll care about identifying the exact platform bundles as soon as we support more than mac.
    const macBundles: ReleaseBundleProps[] = React.useMemo(() => {
        const macBundles: ReleaseBundleProps[] = []
        const releaseManifests: [Result<ReleaseManifest> | null, ReleaseChannel][] = [[stableReleaseManifest, "stable"], [latestReleaseManifest, "latest"], [devReleaseManifest, "dev"]];
        for (const [manifest, channel] of releaseManifests) {
            if (manifest != null && manifest.type == RESULT_OK) {
                for (const bundle of manifest.value.bundles) {
                    if (bundle.bundle_type == "Dmg") {
                        macBundles.push({
                            name: bundle.name,
                            channel: channel,
                            pubDate: manifest.value.pub_date,
                            url: bundle.url,
                            version: manifest.value.version
                        });
                    }
                }
            }
        }
        return macBundles;
    }, [stableReleaseManifest, latestReleaseManifest, devReleaseManifest]);

    return (
        <div className={classNames(styles.native_apps_container, props.className)}>
            <div className={styles.native_app_platform_title}>
                Native Apps
            </div>
            <div className={styles.native_app_platform_bundles}>
                {macBundles.map((bundle, index) => (
                    <ReleaseBundle key={index} {...bundle} />
                ))}
            </div>
        </div>
    );
}
