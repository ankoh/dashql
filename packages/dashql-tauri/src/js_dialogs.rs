//! The dialogs of the page, `alert`, `confirm` and `prompt`.
//!
//! WebKit asks the UI delegate of a web view for them, and wry's delegate has none of the three methods: without them
//! `confirm()` answers false at once, `alert()` shows nothing and `prompt()` answers null, so the page could never
//! confirm a deletion. The app adds the methods to the class of the delegate at run time, as the trust hook adds its
//! own (src/trust.rs), and sets the delegate again. macOS asks with an NSAlert, iOS with a UIAlertController. A
//! delegate that has a method already keeps it.
//!
//! The tests of the app answer the dialogs themselves (`dialogs accept|dismiss` of src/test_control.rs): the dialog
//! isn't shown, the app prints it as `__DASHQL_DIALOG__ {"kind": ..., "message": ...}`.

use std::sync::Mutex;

/// The kinds of dialogs
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Alert,
    Confirm,
    Prompt,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Alert => "alert",
            Kind::Confirm => "confirm",
            Kind::Prompt => "prompt",
        }
    }
}

/// How the tests answer the dialogs, None shows them
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TestAnswer {
    /// OK: `confirm` is true, `prompt` gives its default text
    Accept,
    /// Cancel: `confirm` is false, `prompt` gives null
    Dismiss,
}

static TEST_ANSWER: Mutex<Option<TestAnswer>> = Mutex::new(None);

/// Answer the dialogs without showing them, for the tests of the app
pub fn answer_for_tests(answer: Option<TestAnswer>) {
    *TEST_ANSWER.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = answer;
}

/// The answer of the tests, printed with the dialog
fn test_answer(kind: Kind, message: &str) -> Option<TestAnswer> {
    let answer = *TEST_ANSWER.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(answer) = answer {
        let accepted = answer == TestAnswer::Accept;
        println!(
            "__DASHQL_DIALOG__ {}",
            serde_json::json!({ "kind": kind.as_str(), "message": message, "accepted": accepted })
        );
    }
    answer
}

/// The text of a message for a C string: WebKit's strings may hold NUL, which ends a C string
fn c_text(text: &str) -> std::ffi::CString {
    std::ffi::CString::new(text.replace('\0', " ")).unwrap_or_default()
}

/// What the hook did
#[derive(Debug, Default)]
pub struct Installed {
    /// The methods that the app added, the delegate had the others
    pub added: Vec<&'static str>,
}

#[cfg(target_vendor = "apple")]
mod apple {
    use super::{c_text, test_answer, Installed, Kind, TestAnswer};
    use block2::{Block, RcBlock};
    use objc2::runtime::{AnyClass, AnyObject, Bool, Imp, Sel};
    use objc2::{ffi, msg_send, sel};
    use std::ffi::{c_char, c_void, CStr};

    type AlertHandler = Block<dyn Fn()>;
    type ConfirmHandler = Block<dyn Fn(Bool)>;
    type PromptHandler = Block<dyn Fn(*mut AnyObject)>;

    /// An autoreleased NSString
    unsafe fn ns_string(text: &str) -> *mut AnyObject {
        let text = c_text(text);
        unsafe { msg_send![objc2::class!(NSString), stringWithUTF8String: text.as_ptr()] }
    }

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

    /// How the user answered
    enum Answer {
        Ok(Option<String>),
        Cancel,
    }

    #[cfg(target_os = "macos")]
    mod native {
        use super::{ns_string, string, Answer, Kind};
        use objc2::encode::{Encode, Encoding};
        use objc2::msg_send;
        use objc2::rc::{Allocated, Retained};
        use objc2::runtime::AnyObject;

        #[repr(C)]
        #[derive(Clone, Copy)]
        struct Point {
            x: f64,
            y: f64,
        }
        #[repr(C)]
        #[derive(Clone, Copy)]
        struct Size {
            width: f64,
            height: f64,
        }
        #[repr(C)]
        #[derive(Clone, Copy)]
        struct Rect {
            origin: Point,
            size: Size,
        }
        // SAFETY: the layouts of CGPoint, CGSize and CGRect on 64-bit Apple platforms
        unsafe impl Encode for Point {
            const ENCODING: Encoding = Encoding::Struct("CGPoint", &[f64::ENCODING, f64::ENCODING]);
        }
        unsafe impl Encode for Size {
            const ENCODING: Encoding = Encoding::Struct("CGSize", &[f64::ENCODING, f64::ENCODING]);
        }
        unsafe impl Encode for Rect {
            const ENCODING: Encoding = Encoding::Struct("CGRect", &[Point::ENCODING, Size::ENCODING]);
        }

        /// NSAlertFirstButtonReturn
        const FIRST_BUTTON: isize = 1000;

        /// Ask with an NSAlert in a modal loop, then answer: WebKit waits for the handler, the page waits with it
        pub unsafe fn ask(
            _webview: *mut AnyObject,
            kind: Kind,
            message: &str,
            default: &str,
            done: Box<dyn FnOnce(Answer)>,
        ) {
            unsafe {
                let Some(alert): Option<Retained<AnyObject>> = msg_send![objc2::class!(NSAlert), new] else {
                    done(Answer::Cancel);
                    return;
                };
                let () = msg_send![&*alert, setMessageText: ns_string(message)];
                let _: *mut AnyObject = msg_send![&*alert, addButtonWithTitle: ns_string("OK")];
                if kind != Kind::Alert {
                    let _: *mut AnyObject = msg_send![&*alert, addButtonWithTitle: ns_string("Cancel")];
                }
                let mut field: Option<Retained<AnyObject>> = None;
                if kind == Kind::Prompt {
                    let frame = Rect { origin: Point { x: 0.0, y: 0.0 }, size: Size { width: 300.0, height: 24.0 } };
                    let allocated: Allocated<AnyObject> = msg_send![objc2::class!(NSTextField), alloc];
                    field = msg_send![allocated, initWithFrame: frame];
                    if let Some(field) = &field {
                        let () = msg_send![&**field, setStringValue: ns_string(default)];
                        let () = msg_send![&*alert, setAccessoryView: &**field];
                        let window: *mut AnyObject = msg_send![&*alert, window];
                        let () = msg_send![window, setInitialFirstResponder: &**field];
                    }
                }
                let response: isize = msg_send![&*alert, runModal];
                let answer = if response == FIRST_BUTTON {
                    Answer::Ok(field.as_ref().map(|field| string(msg_send![&**field, stringValue])))
                } else {
                    Answer::Cancel
                };
                done(answer);
            }
        }
    }

    #[cfg(target_os = "ios")]
    mod native {
        use super::{ns_string, string, Answer, Kind};
        use block2::RcBlock;
        use objc2::msg_send;
        use objc2::rc::Retained;
        use objc2::runtime::AnyObject;
        use std::cell::RefCell;
        use std::rc::Rc;

        /// UIAlertControllerStyleAlert, UIAlertActionStyleDefault and UIAlertActionStyleCancel
        const STYLE_ALERT: isize = 1;
        const ACTION_DEFAULT: isize = 0;
        const ACTION_CANCEL: isize = 1;

        /// The view controller on top of the window of the web view, the alert is presented from it
        unsafe fn top_view_controller(webview: *mut AnyObject) -> *mut AnyObject {
            unsafe {
                let window: *mut AnyObject = msg_send![webview, window];
                if window.is_null() {
                    return std::ptr::null_mut();
                }
                let mut controller: *mut AnyObject = msg_send![window, rootViewController];
                while !controller.is_null() {
                    let presented: *mut AnyObject = msg_send![controller, presentedViewController];
                    if presented.is_null() {
                        break;
                    }
                    controller = presented;
                }
                controller
            }
        }

        /// Present a UIAlertController and answer from the action that the user taps
        pub unsafe fn ask(
            webview: *mut AnyObject,
            kind: Kind,
            message: &str,
            default: &str,
            done: Box<dyn FnOnce(Answer)>,
        ) {
            unsafe {
                let controller = top_view_controller(webview);
                if controller.is_null() {
                    done(Answer::Cancel);
                    return;
                }
                let alert: *mut AnyObject = msg_send![
                    objc2::class!(UIAlertController),
                    alertControllerWithTitle: std::ptr::null_mut::<AnyObject>(),
                    message: ns_string(message),
                    preferredStyle: STYLE_ALERT
                ];
                if kind == Kind::Prompt {
                    let text: Option<Retained<AnyObject>> = Retained::retain(ns_string(default));
                    let configure = RcBlock::new(move |field: *mut AnyObject| {
                        if let Some(text) = &text {
                            let () = msg_send![field, setText: &**text];
                        }
                    });
                    let () = msg_send![alert, addTextFieldWithConfigurationHandler: &*configure];
                }
                // One of the actions answers, once
                let done = Rc::new(RefCell::new(Some(done)));
                let ok_done = done.clone();
                let alert_ref = alert as usize;
                let ok = RcBlock::new(move |_action: *mut AnyObject| {
                    let Some(done) = ok_done.borrow_mut().take() else { return };
                    let text = (kind == Kind::Prompt).then(|| {
                        let fields: *mut AnyObject = msg_send![alert_ref as *mut AnyObject, textFields];
                        let field: *mut AnyObject = msg_send![fields, firstObject];
                        if field.is_null() {
                            String::new()
                        } else {
                            string(msg_send![field, text])
                        }
                    });
                    done(Answer::Ok(text));
                });
                let action: *mut AnyObject = msg_send![
                    objc2::class!(UIAlertAction),
                    actionWithTitle: ns_string("OK"),
                    style: ACTION_DEFAULT,
                    handler: &*ok
                ];
                let () = msg_send![alert, addAction: action];
                if kind != Kind::Alert {
                    let cancel = RcBlock::new(move |_action: *mut AnyObject| {
                        if let Some(done) = done.borrow_mut().take() {
                            done(Answer::Cancel);
                        }
                    });
                    let action: *mut AnyObject = msg_send![
                        objc2::class!(UIAlertAction),
                        actionWithTitle: ns_string("Cancel"),
                        style: ACTION_CANCEL,
                        handler: &*cancel
                    ];
                    let () = msg_send![alert, addAction: action];
                }
                let () = msg_send![
                    controller,
                    presentViewController: alert,
                    animated: true,
                    completion: std::ptr::null_mut::<AnyObject>()
                ];
            }
        }
    }

    /// Ask, or answer as the tests say
    unsafe fn ask(webview: *mut AnyObject, kind: Kind, message: &str, default: &str, done: Box<dyn FnOnce(Answer)>) {
        match test_answer(kind, message) {
            Some(TestAnswer::Accept) => done(Answer::Ok((kind == Kind::Prompt).then(|| default.to_string()))),
            Some(TestAnswer::Dismiss) => done(Answer::Cancel),
            None => unsafe { native::ask(webview, kind, message, default, done) },
        }
    }

    /// -webView:runJavaScriptAlertPanelWithMessage:initiatedByFrame:completionHandler:
    unsafe extern "C-unwind" fn run_alert(
        _this: *mut AnyObject,
        _cmd: Sel,
        webview: *mut AnyObject,
        message: *mut AnyObject,
        _frame: *mut AnyObject,
        handler: *mut AlertHandler,
    ) {
        // SAFETY: WebKit's handler, copied to call it when the dialog closes
        let Some(handler) = (unsafe { RcBlock::copy(handler) }) else { return };
        let message = unsafe { string(message) };
        unsafe { ask(webview, Kind::Alert, &message, "", Box::new(move |_| handler.call(()))) };
    }

    /// -webView:runJavaScriptConfirmPanelWithMessage:initiatedByFrame:completionHandler:
    unsafe extern "C-unwind" fn run_confirm(
        _this: *mut AnyObject,
        _cmd: Sel,
        webview: *mut AnyObject,
        message: *mut AnyObject,
        _frame: *mut AnyObject,
        handler: *mut ConfirmHandler,
    ) {
        // SAFETY: WebKit's handler, copied to call it when the dialog closes
        let Some(handler) = (unsafe { RcBlock::copy(handler) }) else { return };
        let message = unsafe { string(message) };
        unsafe {
            ask(
                webview,
                Kind::Confirm,
                &message,
                "",
                Box::new(move |answer| handler.call((Bool::new(matches!(answer, Answer::Ok(_))),))),
            )
        };
    }

    /// -webView:runJavaScriptTextInputPanelWithPrompt:defaultText:initiatedByFrame:completionHandler:
    unsafe extern "C-unwind" fn run_prompt(
        _this: *mut AnyObject,
        _cmd: Sel,
        webview: *mut AnyObject,
        prompt: *mut AnyObject,
        default: *mut AnyObject,
        _frame: *mut AnyObject,
        handler: *mut PromptHandler,
    ) {
        // SAFETY: WebKit's handler, copied to call it when the dialog closes
        let Some(handler) = (unsafe { RcBlock::copy(handler) }) else { return };
        let (prompt, default) = unsafe { (string(prompt), string(default)) };
        let done: Box<dyn FnOnce(Answer)> = Box::new(move |answer| match answer {
            // SAFETY: an autoreleased NSString, on the main thread
            Answer::Ok(text) => handler.call((unsafe { ns_string(&text.unwrap_or_default()) },)),
            Answer::Cancel => handler.call((std::ptr::null_mut(),)),
        });
        unsafe { ask(webview, Kind::Prompt, &prompt, &default, done) };
    }

    /// Add a method to a class unless its instances answer the selector already
    unsafe fn add(
        class: *const AnyClass,
        delegate: *mut AnyObject,
        selector: Sel,
        imp: Imp,
        types: &CStr,
    ) -> Result<bool, String> {
        let responds: bool = unsafe { msg_send![delegate, respondsToSelector: selector] };
        if responds {
            return Ok(false);
        }
        let added = unsafe { ffi::class_addMethod(class.cast_mut(), selector, imp, types.as_ptr()) };
        if !added.as_bool() {
            return Err(format!("could not add {} to the UI delegate", selector.name().to_string_lossy()));
        }
        Ok(true)
    }

    /// Add the dialogs to the class of the UI delegate of a WKWebView and set the delegate again
    ///
    /// # Safety
    /// `webview` is a WKWebView, and this runs on the main thread
    pub unsafe fn install(webview: *mut c_void) -> Result<Installed, String> {
        let webview = webview.cast::<AnyObject>();
        if webview.is_null() {
            return Err("no web view".into());
        }
        let delegate: *mut AnyObject = unsafe { msg_send![webview, UIDelegate] };
        if delegate.is_null() {
            return Err("the web view has no UI delegate".into());
        }
        let class: *const AnyClass = unsafe { ffi::object_getClass(delegate) };
        if class.is_null() {
            return Err("the UI delegate has no class".into());
        }
        // SAFETY: the signatures are the ones of the selectors: void; self, _cmd, the objects, the block
        let (alert, confirm, prompt): (Imp, Imp, Imp) = unsafe {
            (
                std::mem::transmute::<unsafe extern "C-unwind" fn(_, _, _, _, _, _), Imp>(
                    run_alert as unsafe extern "C-unwind" fn(_, _, _, _, _, _),
                ),
                std::mem::transmute::<unsafe extern "C-unwind" fn(_, _, _, _, _, _), Imp>(
                    run_confirm as unsafe extern "C-unwind" fn(_, _, _, _, _, _),
                ),
                std::mem::transmute::<unsafe extern "C-unwind" fn(_, _, _, _, _, _, _), Imp>(
                    run_prompt as unsafe extern "C-unwind" fn(_, _, _, _, _, _, _),
                ),
            )
        };
        let mut installed = Installed::default();
        let methods = [
            (
                "alert",
                sel!(webView:runJavaScriptAlertPanelWithMessage:initiatedByFrame:completionHandler:),
                alert,
                c"v@:@@@?",
            ),
            (
                "confirm",
                sel!(webView:runJavaScriptConfirmPanelWithMessage:initiatedByFrame:completionHandler:),
                confirm,
                c"v@:@@@?",
            ),
            (
                "prompt",
                sel!(webView:runJavaScriptTextInputPanelWithPrompt:defaultText:initiatedByFrame:completionHandler:),
                prompt,
                c"v@:@@@@?",
            ),
        ];
        for (name, selector, imp, types) in methods {
            if unsafe { add(class, delegate, selector, imp, types) }? {
                installed.added.push(name);
            }
        }
        let () = unsafe { msg_send![webview, setUIDelegate: delegate] };
        Ok(installed)
    }
}

#[cfg(target_vendor = "apple")]
pub use apple::install;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn messages_become_c_strings() {
        assert_eq!(c_text("Delete \"a\"?").to_str().unwrap(), "Delete \"a\"?");
        assert_eq!(c_text("a\0b").to_str().unwrap(), "a b");
    }
}
