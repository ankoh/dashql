//! The keys and the signatures of the updates of the Tauri host (src/updates.rs), in the formats of `tauri signer`:
//! a key or a signature is the base64 of its minisign file. The public key goes into
//! `MACOS_UPDATE_SIGNING_PUBLIC_KEY` of src/updates.rs, the secret key and its password are secrets of CI,
//! `MACOS_UPDATE_SIGNING_KEY` and `MACOS_UPDATE_SIGNING_SECRET` (docs/misc/build_signing.md), and the signature of an
//! archive goes into the `latest.json` of its channel.

use base64::Engine;

const BASE64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

/// The environment variables of the secret key and its password, named as the secrets of CI
pub const SECRET_KEY_ENV: &str = "MACOS_UPDATE_SIGNING_KEY";
pub const PASSWORD_ENV: &str = "MACOS_UPDATE_SIGNING_SECRET";

/// A new key pair: the public key and the secret key, encrypted with `password`
pub fn generate(password: &str) -> Result<(String, String), String> {
    if password.is_empty() {
        return Err("the secret key needs a password".into());
    }
    let pair = minisign::KeyPair::generate_encrypted_keypair(Some(password.to_string())).map_err(|e| e.to_string())?;
    let public = pair.pk.to_box().map_err(|e| e.to_string())?.into_string();
    let secret = pair.sk.to_box(Some("the updates of DashQL")).map_err(|e| e.to_string())?.into_string();
    Ok((BASE64.encode(public), BASE64.encode(secret)))
}

fn decode(text: &str, what: &str) -> Result<String, String> {
    let bytes = BASE64.decode(text.trim()).map_err(|e| format!("the {what} is no base64: {e}"))?;
    String::from_utf8(bytes).map_err(|_| format!("the {what} is no text"))
}

/// The signature of the archive `file_name` with the bytes of `data`
pub fn sign(secret: &str, password: &str, file_name: &str, data: impl std::io::Read) -> Result<String, String> {
    let secret = minisign::SecretKeyBox::from_string(&decode(secret, "secret key")?).map_err(|e| e.to_string())?;
    let secret = secret.into_secret_key(Some(password.to_string())).map_err(|e| e.to_string())?;
    let timestamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
    let trusted = format!("timestamp:{timestamp}\tfile:{file_name}");
    let signature = minisign::sign(None, &secret, data, Some(&trusted), Some("signature from the updates of DashQL"))
        .map_err(|e| e.to_string())?;
    Ok(BASE64.encode(signature.into_string()))
}

/// Does `signature` sign `data` with the secret key of `public`?
pub fn verify(public: &str, signature: &str, data: impl std::io::Read + std::io::Seek) -> Result<(), String> {
    let public = minisign::PublicKeyBox::from_string(&decode(public, "public key")?).map_err(|e| e.to_string())?;
    let public = public.into_public_key().map_err(|e| e.to_string())?;
    let signature = minisign::SignatureBox::from_string(&decode(signature, "signature")?).map_err(|e| e.to_string())?;
    minisign::verify(&public, &signature, data, true, false, false).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_signature_verifies_with_its_key_only() {
        let (public, secret) = generate("pw").unwrap();
        let signature = sign(&secret, "pw", "DashQL.app.tar.gz", &b"the archive"[..]).unwrap();
        assert_eq!(verify(&public, &signature, std::io::Cursor::new(b"the archive")), Ok(()));
        assert!(verify(&public, &signature, std::io::Cursor::new(b"another archive")).is_err());
        let (other, _) = generate("pw").unwrap();
        assert!(verify(&other, &signature, std::io::Cursor::new(b"the archive")).is_err());
        // The trusted comment names the file, as `tauri signer sign` does
        let text = decode(&signature, "signature").unwrap();
        assert!(text.lines().nth(2).is_some_and(|line| line.ends_with("\tfile:DashQL.app.tar.gz")), "{text}");
    }

    #[test]
    fn the_secret_key_needs_its_password() {
        assert!(generate("").is_err());
        let (_, secret) = generate("pw").unwrap();
        assert!(sign(&secret, "wrong", "a", &b""[..]).is_err());
        assert!(sign("not base64!", "pw", "a", &b""[..]).is_err());
    }
}
