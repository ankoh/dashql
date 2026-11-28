//! The app under test with `--test-control` (src/test_control.rs), for the tests that run the real app. Each test
//! uses what it needs
#![allow(dead_code)]

use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, ExitStatus, Stdio};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

use serde_json::Value;

/// The longest the page takes to start, the timeout of the smoke test
pub const STARTUP: Duration = Duration::from_secs(150);

pub fn runfile(variable: &str) -> PathBuf {
    let path = std::env::var(variable).unwrap_or_else(|_| panic!("{variable} is not set"));
    std::fs::canonicalize(&path).unwrap_or_else(|e| panic!("{path}: {e}"))
}

/// The app under test, killed when dropped
pub struct App {
    child: Child,
    stdin: ChildStdin,
    lines: Receiver<String>,
}

impl App {
    pub fn start(extra: &[String]) -> App {
        App::start_with(extra, |_| {})
    }

    /// Start with the environment that `configure` sets
    pub fn start_with(extra: &[String], configure: impl FnOnce(&mut Command)) -> App {
        let mut command = Command::new(runfile("DASHQL_TAURI_APP"));
        configure(&mut command);
        let mut child = command
            .arg(format!("--renderer={}", runfile("DASHQL_TAURI_RENDERER").display()))
            .arg("--test-control")
            .args(extra)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("the app starts");
        let stdin = child.stdin.take().expect("stdin");
        let stdout = child.stdout.take().expect("stdout");
        let (send, lines) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                println!("[app] {}", line.chars().take(400).collect::<String>());
                if send.send(line).is_err() {
                    break;
                }
            }
        });
        App { child, stdin, lines }
    }

    pub fn pid(&self) -> u32 {
        self.child.id()
    }

    pub fn send(&mut self, command: &str) {
        if writeln!(self.stdin, "{command}").and_then(|_| self.stdin.flush()).is_err() {
            let status = self.child.wait();
            panic!("the app exited before {command}: {status:?}");
        }
    }

    /// The JSON of the next line with `prefix` that `accept` takes
    pub fn wait_for(&self, prefix: &str, timeout: Duration, accept: impl Fn(&Value) -> bool) -> Value {
        let deadline = Instant::now() + timeout;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            match self.lines.recv_timeout(left) {
                Ok(line) => {
                    if let Some(json) = line.strip_prefix(prefix).and_then(|rest| rest.strip_prefix(' ')) {
                        let value: Value = serde_json::from_str(json).unwrap_or(Value::Null);
                        if accept(&value) {
                            return value;
                        }
                    }
                }
                Err(RecvTimeoutError::Timeout) => panic!("no {prefix} line in {timeout:?}"),
                Err(RecvTimeoutError::Disconnected) => panic!("the app exited before a {prefix} line"),
            }
        }
    }

    /// What the trust hook decided and what the server of the app served
    pub fn stats(&mut self) -> Value {
        self.send("stats");
        self.wait_for("__DASHQL_TRUST__", Duration::from_secs(10), |v| v.get("trust").is_some())
    }

    /// How the app ended, None if it still runs after `timeout`
    pub fn wait_exit(&mut self, timeout: Duration) -> Option<ExitStatus> {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if let Ok(Some(status)) = self.child.try_wait() {
                return Some(status);
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        None
    }

    pub fn quit(mut self) {
        self.send("quit");
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            if let Ok(Some(_)) = self.child.try_wait() {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

impl Drop for App {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
