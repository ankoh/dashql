//! Base64 as the browsers encode and decode it, like `btoa` and `atob`.

use base64::alphabet;
use base64::engine::general_purpose::{GeneralPurpose, NO_PAD, STANDARD};
use base64::Engine;

/// Decodes like `atob` once the padding is gone: no padding, and the bits after the last byte are dropped
const ATOB: GeneralPurpose = GeneralPurpose::new(&alphabet::STANDARD, NO_PAD.with_decode_allow_trailing_bits(true));

/// Encode bytes in base64 with padding, like `btoa`
pub fn base64_encode(bytes: &[u8]) -> String {
    STANDARD.encode(bytes)
}

/// Decode base64 like `atob`: ASCII whitespace is skipped and the padding is optional. None if the text is no
/// base64.
pub fn base64_decode(text: &str) -> Option<Vec<u8>> {
    let mut symbols: Vec<u8> = text.bytes().filter(|b| !matches!(b, b' ' | b'\t' | b'\n' | b'\x0c' | b'\r')).collect();
    if symbols.len().is_multiple_of(4) {
        // Up to two padding characters at the end
        for _ in 0..2 {
            if symbols.last() == Some(&b'=') {
                symbols.pop();
            }
        }
    }
    ATOB.decode(symbols).ok()
}
