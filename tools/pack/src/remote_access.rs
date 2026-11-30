use anyhow::{anyhow, Result};
use std::collections::HashMap;

/// The variables of the environment of the process, which the commands get as a parameter
pub type Env = HashMap<String, String>;

/// The R2 credentials of the release bucket, read from the environment
pub struct RemoteAccess {
    /// The R2 S3 endpoint URL (`DASHQL_GET_R2_ENDPOINT`)
    pub r2_endpoint: String,
    /// The R2 access key id (`DASHQL_GET_R2_ACCESS_KEY_ID`)
    pub r2_access_key_id: String,
    /// The R2 secret access key (`DASHQL_GET_R2_SECRET_ACCESS_KEY`)
    pub r2_secret_access_key: String,
}

impl RemoteAccess {
    pub fn from_env(env: &Env) -> Result<RemoteAccess> {
        let var = |name: &str| {
            env.get(name)
                .filter(|value| !value.is_empty())
                .cloned()
                .ok_or_else(|| anyhow!("the environment variable {name} is not set"))
        };
        Ok(RemoteAccess {
            r2_endpoint: var("DASHQL_GET_R2_ENDPOINT")?,
            r2_access_key_id: var("DASHQL_GET_R2_ACCESS_KEY_ID")?,
            r2_secret_access_key: var("DASHQL_GET_R2_SECRET_ACCESS_KEY")?,
        })
    }

    /// Build the client of the release bucket
    pub fn r2_client(&self) -> aws_sdk_s3::Client {
        let credentials = aws_credential_types::provider::SharedCredentialsProvider::new(self.get_credentials());
        let config = aws_sdk_s3::Config::builder()
            .behavior_version_latest()
            .endpoint_url(&self.r2_endpoint)
            .region(aws_config::Region::new("auto"))
            .credentials_provider(credentials)
            .build();
        aws_sdk_s3::Client::from_conf(config)
    }

    pub fn get_credentials(&self) -> aws_credential_types::Credentials {
        aws_credential_types::Credentials::new(
            self.r2_access_key_id.clone(),
            self.r2_secret_access_key.clone(),
            None,
            None,
            "r2",
        )
    }
}
