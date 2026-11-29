//! The trust of the loopback origin: the web view accepts the certificate of this launch and nothing else
//! (docs/design/tauri_origin.md).
//!
//! wry's navigation delegate has no `webView:didReceiveAuthenticationChallenge:completionHandler:`, so WebKit applies
//! the trust of the system and refuses the self-signed certificate. The app adds the method to the class of the
//! delegate at run time and sets the delegate again, WebKit reads which methods a delegate has when it is set. The
//! window starts on `about:blank`, the first load of the origin comes after the hook. If the delegate already had
//! the method (a wry that handles challenges itself), the app doesn't start: its pin would no longer be the one that
//! decides.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;

/// The host of the origin. Never `localhost`, which the system may resolve to `::1` or something else
pub const HOST: &str = "127.0.0.1";

/// What the handler tells WebKit, the values of `NSURLSessionAuthChallengeDisposition`
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Decision {
    /// The certificate of the server is the pinned one, use a credential for its trust
    UseCredential = 0,
    /// Not the origin or not a question of server trust, WebKit decides as it would without the handler
    PerformDefault = 1,
    /// The origin with another certificate, the load fails
    Cancel = 2,
}

/// The decision for a challenge of `method` from `host:port`, with the SHA-256 of the leaf the server presented
pub fn decide(method: &str, host: &str, port: i64, leaf_sha256: Option<&[u8; 32]>, pin: Option<&[u8; 32]>) -> Decision {
    if method != "NSURLAuthenticationMethodServerTrust" || host != HOST || port != i64::from(crate::server::port()) {
        return Decision::PerformDefault;
    }
    match (leaf_sha256, pin) {
        (Some(leaf), Some(pin)) if leaf == pin => Decision::UseCredential,
        _ => Decision::Cancel,
    }
}

/// The pin of this launch, set once before the hook
static PIN: OnceLock<[u8; 32]> = OnceLock::new();

/// Pin the certificate of the origin. A second pin is refused, the pin of a launch never changes
pub fn set_pin(sha256: [u8; 32]) -> Result<(), String> {
    PIN.set(sha256).map_err(|_| "the certificate of the origin is pinned already".to_string())
}

/// The decisions so far, the tests of the pin print them
#[derive(Default)]
pub struct TrustStats {
    pub accepted: AtomicU64,
    pub cancelled: AtomicU64,
    pub default_handling: AtomicU64,
}

pub static STATS: TrustStats =
    TrustStats { accepted: AtomicU64::new(0), cancelled: AtomicU64::new(0), default_handling: AtomicU64::new(0) };

impl TrustStats {
    fn count(&self, decision: Decision) {
        let counter = match decision {
            Decision::UseCredential => &self.accepted,
            Decision::PerformDefault => &self.default_handling,
            Decision::Cancel => &self.cancelled,
        };
        counter.fetch_add(1, Ordering::SeqCst);
    }

    pub fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "accepted": self.accepted.load(Ordering::SeqCst),
            "cancelled": self.cancelled.load(Ordering::SeqCst),
            "defaultHandling": self.default_handling.load(Ordering::SeqCst),
        })
    }
}

/// What the hook found on the delegate
#[derive(Debug)]
pub struct Installed {
    pub delegate_class: String,
}

#[cfg(target_vendor = "apple")]
mod apple {
    use super::{decide, Decision, Installed, PIN, STATS};
    use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
    use objc2::{ffi, msg_send, sel};
    use sha2::{Digest, Sha256};
    use std::ffi::{c_char, c_void, CStr};

    #[link(name = "Security", kind = "framework")]
    unsafe extern "C" {
        fn SecTrustCopyCertificateChain(trust: *const c_void) -> *const c_void;
        fn SecCertificateCopyData(certificate: *const c_void) -> *const c_void;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFArrayGetCount(array: *const c_void) -> isize;
        fn CFArrayGetValueAtIndex(array: *const c_void, index: isize) -> *const c_void;
        fn CFDataGetLength(data: *const c_void) -> isize;
        fn CFDataGetBytePtr(data: *const c_void) -> *const u8;
        fn CFRelease(object: *const c_void);
    }

    type Handler = block2::Block<dyn Fn(isize, *mut AnyObject)>;

    /// The UTF-8 of an NSString, empty for nil
    unsafe fn string(object: *mut AnyObject) -> String {
        if object.is_null() {
            return String::new();
        }
        let utf8: *const c_char = unsafe { msg_send![object, UTF8String] };
        if utf8.is_null() {
            return String::new();
        }
        unsafe { CStr::from_ptr(utf8) }.to_string_lossy().into_owned()
    }

    /// The SHA-256 of the DER of the leaf of a SecTrust
    unsafe fn leaf_sha256(trust: *const c_void) -> Option<[u8; 32]> {
        if trust.is_null() {
            return None;
        }
        unsafe {
            let chain = SecTrustCopyCertificateChain(trust);
            if chain.is_null() {
                return None;
            }
            let mut hash = None;
            if CFArrayGetCount(chain) > 0 {
                let data = SecCertificateCopyData(CFArrayGetValueAtIndex(chain, 0));
                if !data.is_null() {
                    let length = usize::try_from(CFDataGetLength(data)).unwrap_or(0);
                    let bytes = CFDataGetBytePtr(data);
                    if !bytes.is_null() {
                        hash = Some(Sha256::digest(std::slice::from_raw_parts(bytes, length)).into());
                    }
                    CFRelease(data);
                }
            }
            CFRelease(chain);
            hash
        }
    }

    /// -webView:didReceiveAuthenticationChallenge:completionHandler:
    unsafe extern "C-unwind" fn did_receive_challenge(
        _this: *mut AnyObject,
        _cmd: Sel,
        _webview: *mut AnyObject,
        challenge: *mut AnyObject,
        handler: *mut Handler,
    ) {
        if handler.is_null() {
            return;
        }
        let handler = unsafe { &*handler };
        let space: *mut AnyObject =
            if challenge.is_null() { std::ptr::null_mut() } else { unsafe { msg_send![challenge, protectionSpace] } };
        if space.is_null() {
            STATS.count(Decision::PerformDefault);
            handler.call((Decision::PerformDefault as isize, std::ptr::null_mut()));
            return;
        }
        let method = unsafe { string(msg_send![space, authenticationMethod]) };
        let host = unsafe { string(msg_send![space, host]) };
        let port: isize = unsafe { msg_send![space, port] };
        let trust: *const c_void = if method == "NSURLAuthenticationMethodServerTrust" {
            unsafe { msg_send![space, serverTrust] }
        } else {
            std::ptr::null()
        };
        let leaf = unsafe { leaf_sha256(trust) };
        let decision = decide(&method, &host, port as i64, leaf.as_ref(), PIN.get());
        STATS.count(decision);
        if decision == Decision::UseCredential {
            let credential: *mut AnyObject =
                unsafe { msg_send![objc2::class!(NSURLCredential), credentialForTrust: trust] };
            handler.call((decision as isize, credential));
        } else {
            handler.call((decision as isize, std::ptr::null_mut()));
        }
    }

    /// Add the handler to the class of the navigation delegate of a WKWebView and set the delegate again
    ///
    /// # Safety
    /// `webview` is a WKWebView, and this runs on the main thread
    pub unsafe fn install(webview: *mut c_void) -> Result<Installed, String> {
        if PIN.get().is_none() {
            return Err("the certificate of the origin is not pinned".into());
        }
        let webview = webview.cast::<AnyObject>();
        if webview.is_null() {
            return Err("no web view".into());
        }
        let delegate: *mut AnyObject = unsafe { msg_send![webview, navigationDelegate] };
        if delegate.is_null() {
            return Err("the web view has no navigation delegate".into());
        }
        let class: *const AnyClass = unsafe { ffi::object_getClass(delegate) };
        if class.is_null() {
            return Err("the navigation delegate has no class".into());
        }
        let delegate_class = unsafe { CStr::from_ptr(ffi::class_getName(class)) }.to_string_lossy().into_owned();
        let selector = sel!(webView:didReceiveAuthenticationChallenge:completionHandler:);
        // SAFETY: the signature is the one of the selector, v@:@@@? (void; self, _cmd, webView, challenge, block)
        let imp: Imp = unsafe {
            std::mem::transmute::<unsafe extern "C-unwind" fn(_, _, _, _, _), Imp>(
                did_receive_challenge as unsafe extern "C-unwind" fn(_, _, _, _, _),
            )
        };
        let responded_before: bool = unsafe { msg_send![delegate, respondsToSelector: selector] };
        if responded_before {
            // The class of an earlier window of the app, hooked already
            let method = unsafe { ffi::class_getInstanceMethod(class, selector) };
            let hooked = !method.is_null()
                && unsafe { ffi::method_getImplementation(method) }.map(|current| current as usize)
                    == Some(imp as usize);
            if !hooked {
                return Err(format!(
                    "the navigation delegate {delegate_class} handles authentication challenges itself, the pin would not decide"
                ));
            }
        } else {
            let added = unsafe { ffi::class_addMethod(class.cast_mut(), selector, imp, c"v@:@@@?".as_ptr()) };
            if !added.as_bool() {
                return Err(format!("could not add the challenge handler to {delegate_class}"));
            }
        }
        let () = unsafe { msg_send![webview, setNavigationDelegate: delegate] };
        let responds: bool = unsafe { msg_send![delegate, respondsToSelector: selector] };
        if !responds {
            return Err(format!("{delegate_class} doesn't answer challenges after the hook"));
        }
        Ok(Installed { delegate_class })
    }
}

#[cfg(target_vendor = "apple")]
pub use apple::install;

#[cfg(test)]
mod tests {
    use super::*;

    const TRUST: &str = "NSURLAuthenticationMethodServerTrust";
    // The port of DashQL, the bare binary of the tests has no bundle
    const PORT: i64 = 47823;

    #[test]
    fn accepts_only_the_pinned_certificate_of_the_origin() {
        let pin = [7u8; 32];
        let other = [8u8; 32];
        assert_eq!(decide(TRUST, HOST, PORT, Some(&pin), Some(&pin)), Decision::UseCredential);
        assert_eq!(decide(TRUST, HOST, PORT, Some(&other), Some(&pin)), Decision::Cancel);
        assert_eq!(decide(TRUST, HOST, PORT, None, Some(&pin)), Decision::Cancel);
        // Without a pin nothing is accepted
        assert_eq!(decide(TRUST, HOST, PORT, Some(&pin), None), Decision::Cancel);
    }

    #[test]
    fn leaves_other_challenges_to_webkit() {
        let pin = [7u8; 32];
        assert_eq!(decide(TRUST, "localhost", PORT, Some(&pin), Some(&pin)), Decision::PerformDefault);
        assert_eq!(decide(TRUST, "127.0.0.2", PORT, Some(&pin), Some(&pin)), Decision::PerformDefault);
        assert_eq!(decide(TRUST, HOST, 443, Some(&pin), Some(&pin)), Decision::PerformDefault);
        assert_eq!(decide(TRUST, "dashql.app", 443, Some(&pin), Some(&pin)), Decision::PerformDefault);
        assert_eq!(
            decide("NSURLAuthenticationMethodClientCertificate", HOST, PORT, Some(&pin), Some(&pin)),
            Decision::PerformDefault
        );
        assert_eq!(
            decide("NSURLAuthenticationMethodHTTPBasic", HOST, PORT, None, Some(&pin)),
            Decision::PerformDefault
        );
    }
}
