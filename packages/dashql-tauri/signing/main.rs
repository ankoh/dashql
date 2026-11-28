//! `sign_update`, the keys and the signatures of the updates of the Tauri host (signing/lib.rs).
//!
//! - `sign_update generate <dir>`: a new key pair, `<dir>/macos_update_signing.key` (only for its owner) and
//!   `<dir>/macos_update_signing.pub`, the secret key encrypted with the password of `MACOS_UPDATE_SIGNING_SECRET`.
//!   Once, for the releases.
//! - `sign_update sign <archive>`: `<archive>.sig` with the secret key of `MACOS_UPDATE_SIGNING_KEY`.
//!
//! Relative paths are relative to the folder of `bazel run`.

use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

fn env(name: &str) -> Result<String, String> {
    std::env::var(name).map_err(|_| format!("{name} is not set"))
}

/// A path of the command line; `bazel run` starts the binary in its runfiles
fn argument_path(path: &str) -> PathBuf {
    match std::env::var_os("BUILD_WORKING_DIRECTORY") {
        Some(dir) => Path::new(&dir).join(path),
        None => PathBuf::from(path),
    }
}

fn run(args: &[String]) -> Result<(), String> {
    match args {
        [command, dir] if command == "generate" => {
            let dir = argument_path(dir);
            let (secret_path, public_path) =
                (dir.join("macos_update_signing.key"), dir.join("macos_update_signing.pub"));
            if secret_path.exists() {
                return Err(format!(
                    "{} exists, a new key would replace the key of the releases",
                    secret_path.display()
                ));
            }
            let (public, secret) = update_signing::generate(&env(update_signing::PASSWORD_ENV)?)?;
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&secret_path)
                .and_then(|mut file| file.write_all(secret.as_bytes()))
                .map_err(|e| format!("{}: {e}", secret_path.display()))?;
            std::fs::write(&public_path, &public).map_err(|e| e.to_string())?;
            println!("the secret key: {}", secret_path.display());
            println!("the public key: {}", public_path.display());
            println!("{public}");
            Ok(())
        }
        [command, archive] if command == "sign" => {
            let archive = argument_path(archive);
            let archive = archive.as_path();
            let name = archive.file_name().and_then(|name| name.to_str()).ok_or("the archive has no name")?;
            let file = std::fs::File::open(archive).map_err(|e| format!("{}: {e}", archive.display()))?;
            let secret = env(update_signing::SECRET_KEY_ENV)?;
            let password = env(update_signing::PASSWORD_ENV)?;
            let signature = update_signing::sign(&secret, &password, name, std::io::BufReader::new(file))?;
            let path = PathBuf::from(format!("{}.sig", archive.display()));
            std::fs::write(&path, signature).map_err(|e| e.to_string())
        }
        _ => Err("usage: sign_update generate <dir> | sign_update sign <archive>".into()),
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match run(&args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("sign_update: {error}");
            ExitCode::FAILURE
        }
    }
}
