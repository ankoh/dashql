//! The telemetry events of the instance on the platform of the module, see `docs/wip/telemetry.md`.
//!
//! The recorder of the core runtime collects the events, this service flushes them to the platform: a while after the
//! first event since the last flush, or right away when the page asks (`flushTelemetry`, e.g. when it is hidden). Each
//! flush is one append to the file of the instance, the platform keeps the appends in the order of the calls.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::{Rc, Weak};

use dashql_core::error::{Error, Result};
use dashql_core_runtime::host::{Host, LogLevel};
use dashql_core_runtime::telemetry::{
    parse_uuid, SpanId, TelemetryContext, TelemetryEventData, TelemetryOutcome, TelemetryRecorder, TelemetrySpan,
    TraceId, Uuid, TELEMETRY_FLUSH_DELAY_MS,
};
use dashql_core_runtime::workbook_run::{RunFailureKind, RunResult, ScriptEvent};
use serde::{Deserialize, Serialize};
use tsify::Tsify;

use crate::host::{string_field, JsPlatform};
use crate::views::JsonValue;

/// A span of a telemetry event as the page holds it, the ids as lowercase hex
#[derive(Clone, Debug, Serialize, Deserialize, Tsify)]
#[serde(rename_all = "camelCase")]
#[tsify(missing_as_null)]
pub struct TelemetrySpanRef {
    pub trace_id: String,
    pub span_id: String,
    pub parent_span_id: Option<String>,
    /// When the span began, milliseconds since the epoch
    pub started_at: f64,
}

/// Begin a span of a telemetry event: a child of a parent span, or the first span of a new trace
#[derive(Clone, Debug, Default, Deserialize, Tsify)]
#[serde(rename_all = "camelCase")]
pub struct TelemetrySpanInput {
    #[tsify(optional)]
    pub parent: Option<TelemetrySpanRef>,
    /// When it began, milliseconds since the epoch, now without
    #[tsify(optional)]
    pub started_at: Option<f64>,
}

/// A telemetry event of the page
#[derive(Clone, Debug, Deserialize, Tsify)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryEventInput {
    /// The kind, one of the kinds of the core (`telemetry.rs` of the core runtime)
    pub kind: String,
    /// The span that the event ends, begun with `beginTelemetrySpan`
    #[tsify(optional)]
    pub span: Option<TelemetrySpanRef>,
    /// The parent of an event without a span of its own
    #[tsify(optional)]
    pub parent: Option<TelemetrySpanRef>,
    /// When an event without a span began, milliseconds since the epoch, now without
    #[tsify(optional)]
    pub started_at: Option<f64>,
    /// How long it took in seconds, the time since its span began without
    #[tsify(optional)]
    pub elapsed: Option<f64>,
    /// The local workbook that the event belongs to
    #[tsify(optional)]
    pub workbook_id: Option<String>,
    #[tsify(optional, type = "'ok' | 'failed' | 'cancelled'")]
    pub outcome: Option<String>,
    #[tsify(optional)]
    pub error_code: Option<String>,
    /// The attributes of the kind, strings, numbers and booleans. The others are dropped.
    #[tsify(optional, type = "Record<string, string | number | boolean>")]
    pub attributes: Option<JsonValue>,
}

/// What the recorder of the instance did, for the internals of the app
#[derive(Clone, Debug, Serialize, Tsify)]
#[serde(rename_all = "camelCase")]
#[tsify(missing_as_null)]
pub struct TelemetryStatus {
    pub client_id: String,
    pub instance_id: String,
    /// Events recorded
    pub recorded: u32,
    /// Events that wait for the next flush
    pub pending: u32,
    /// Events that flushes handed to the platform
    pub flushed: u32,
    pub flushed_bytes: f64,
    pub flushes: u32,
    /// The segment that the appends go to, counting from 0
    pub segment: u32,
    /// Appends that failed, their events are lost
    pub failed_appends: u32,
    /// Attributes that were dropped since their kind doesn't have them
    pub dropped_attributes: u32,
    /// When the last append ended, milliseconds since the epoch
    pub last_append_at: Option<f64>,
    pub last_error: Option<String>,
}

/// The state of the service
struct State {
    recorder: TelemetryRecorder,
    client_id: String,
    instance_id: String,
    /// Is a flush scheduled?
    armed: bool,
    failed_appends: u32,
    last_append_at: Option<f64>,
    last_error: Option<String>,
}

/// The telemetry events of the instance
pub(crate) struct Telemetry {
    platform: JsPlatform,
    state: RefCell<State>,
}

/// Lowercase hex of bytes
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The bytes of lowercase or uppercase hex of a length
fn unhex<const N: usize>(text: &str) -> Option<[u8; N]> {
    if text.len() != 2 * N || !text.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    let mut bytes = [0; N];
    for (byte, pair) in bytes.iter_mut().zip(text.as_bytes().chunks_exact(2)) {
        *byte = u8::from_str_radix(std::str::from_utf8(pair).ok()?, 16).ok()?;
    }
    Some(bytes)
}

impl TelemetrySpanRef {
    fn of(span: &TelemetrySpan) -> Self {
        Self {
            trace_id: hex(&span.trace_id),
            span_id: hex(&span.span_id),
            parent_span_id: span.parent_span_id.as_ref().map(|id| hex(id)),
            started_at: span.started_at,
        }
    }

    fn span(&self) -> Result<TelemetrySpan> {
        let invalid = || Error::invalid_argument("the span of a telemetry event has invalid ids");
        let trace_id: TraceId = unhex(&self.trace_id).ok_or_else(invalid)?;
        let span_id: SpanId = unhex(&self.span_id).ok_or_else(invalid)?;
        let parent_span_id = match &self.parent_span_id {
            Some(id) => Some(unhex::<8>(id).ok_or_else(invalid)?),
            None => None,
        };
        Ok(TelemetrySpan { trace_id, span_id, parent_span_id, started_at: self.started_at })
    }
}

impl Telemetry {
    /// The telemetry of a platform that records it, none for one without `telemetry` or with ids that don't read
    pub fn new(platform: &JsPlatform) -> Option<Rc<Telemetry>> {
        let telemetry = platform.telemetry()?;
        let field = |name: &str| string_field(&telemetry, name).unwrap_or_default();
        let client_id = field("clientId");
        let instance_id = field("instanceId");
        let (Some(client), Some(instance)) = (parse_uuid(&client_id), parse_uuid(&instance_id)) else {
            platform.log(LogLevel::Warn, "The telemetry of the platform has invalid ids, recording none", &[]);
            return None;
        };
        let context = TelemetryContext {
            client_id: client,
            instance_id: instance,
            app_version: field("appVersion"),
            build_mode: field("buildMode"),
            platform: field("platform"),
        };
        // The ids of the spans need to be unique, a random id of the platform seeds them
        let seed = platform.random_uuid().ok().and_then(|id| parse_uuid(&id)).unwrap_or(instance);
        let seed = u128::from_be_bytes(seed);
        let seed = (seed >> 64) as u64 ^ seed as u64;
        Some(Rc::new(Telemetry {
            platform: platform.clone(),
            state: RefCell::new(State {
                recorder: TelemetryRecorder::new(context, seed),
                client_id,
                instance_id,
                armed: false,
                failed_appends: 0,
                last_append_at: None,
                last_error: None,
            }),
        }))
    }

    /// Begin a span, now or at a time in milliseconds since the epoch
    pub fn begin(&self, parent: Option<&TelemetrySpan>, started_at: Option<f64>) -> TelemetrySpan {
        let now = started_at.unwrap_or_else(|| self.platform.now());
        self.state.borrow_mut().recorder.begin(parent, now)
    }

    /// Record the event of a span that ended now
    pub fn end(self: &Rc<Self>, span: TelemetrySpan, kind: &str, data: TelemetryEventData) {
        let now = self.platform.now();
        self.end_at(span, now, kind, data);
    }

    fn end_at(self: &Rc<Self>, span: TelemetrySpan, ended_at: f64, kind: &str, data: TelemetryEventData) {
        let recorded = self.state.borrow_mut().recorder.end(span, ended_at, kind, data);
        match recorded {
            Ok(_) => self.schedule(),
            Err(error) => {
                self.platform.log(LogLevel::Warn, "A telemetry event was not recorded", &[("error", error.what())])
            }
        }
    }

    /// Begin a span for the page
    pub fn begin_for_page(&self, input: TelemetrySpanInput) -> Result<TelemetrySpanRef> {
        let parent = input.parent.as_ref().map(TelemetrySpanRef::span).transpose()?;
        Ok(TelemetrySpanRef::of(&self.begin(parent.as_ref(), input.started_at)))
    }

    /// Record an event of the page. Fails for a kind that isn't one, an outcome that isn't one, or ids that don't read.
    pub fn record_for_page(self: &Rc<Self>, input: TelemetryEventInput) -> Result<()> {
        let outcome = match input.outcome.as_deref() {
            Some(name) => Some(
                TelemetryOutcome::from_name(name)
                    .ok_or_else(|| Error::invalid_argument(format!("{name} is no outcome of a telemetry event")))?,
            ),
            None => None,
        };
        let workbook_id = match input.workbook_id.as_deref() {
            Some(id) => Some(parse_uuid(id).ok_or_else(|| Error::invalid_argument("the workbook id is no UUID"))?),
            None => None,
        };
        let attributes = match input.attributes.map(|value| value.0) {
            Some(serde_json::Value::Object(attributes)) => attributes,
            _ => serde_json::Map::new(),
        };
        let data = TelemetryEventData { workbook_id, outcome, error_code: input.error_code, attributes };
        let span = match (input.span, input.parent) {
            (Some(span), _) => span.span()?,
            (None, parent) => {
                let parent = parent.as_ref().map(TelemetrySpanRef::span).transpose()?;
                self.begin(parent.as_ref(), input.started_at)
            }
        };
        let ended_at = match input.elapsed {
            Some(elapsed) => span.started_at + elapsed * 1000.0,
            None if input.started_at.is_some() => span.started_at,
            None => self.platform.now(),
        };
        let recorded = self.state.borrow_mut().recorder.end(span, ended_at, &input.kind, data);
        recorded?;
        self.schedule();
        Ok(())
    }

    /// Flush a while after the first event since the last flush
    fn schedule(self: &Rc<Self>) {
        {
            let mut state = self.state.borrow_mut();
            if state.armed {
                return;
            }
            state.armed = true;
        }
        let telemetry: Weak<Telemetry> = Rc::downgrade(self);
        let sleep = self.platform.sleep(TELEMETRY_FLUSH_DELAY_MS);
        self.platform.spawn(Box::pin(async move {
            sleep.await;
            if let Some(telemetry) = telemetry.upgrade() {
                telemetry.flush().await;
            }
        }));
    }

    /// Append the pending events to the file of the instance, resolves once the platform appended them
    pub fn flush(self: &Rc<Self>) -> impl std::future::Future<Output = ()> + 'static {
        let flushed = {
            let mut state = self.state.borrow_mut();
            state.armed = false;
            state.recorder.flush()
        };
        let append = match flushed {
            Ok(Some(flush)) => Some(self.platform.telemetry_append(flush.segment, &flush.bytes)),
            Ok(None) => None,
            Err(error) => {
                self.failed(error.what().to_string());
                None
            }
        };
        let telemetry = self.clone();
        async move {
            let Some(append) = append else { return };
            match append.await {
                Ok(_) => telemetry.state.borrow_mut().last_append_at = Some(telemetry.platform.now()),
                Err(error) => telemetry.failed(error.to_string()),
            }
        }
    }

    fn failed(&self, error: String) {
        self.platform.log(LogLevel::Warn, "Telemetry events were lost", &[("error", &error)]);
        let mut state = self.state.borrow_mut();
        state.failed_appends += 1;
        state.last_error = Some(error);
    }

    /// What the recorder did
    pub fn status(&self) -> TelemetryStatus {
        let state = self.state.borrow();
        let statistics = state.recorder.statistics();
        TelemetryStatus {
            client_id: state.client_id.clone(),
            instance_id: state.instance_id.clone(),
            recorded: statistics.recorded,
            pending: state.recorder.pending() as u32,
            flushed: statistics.flushed,
            flushed_bytes: statistics.flushed_bytes as f64,
            flushes: statistics.flushes,
            segment: statistics.segment,
            failed_appends: state.failed_appends,
            dropped_attributes: statistics.dropped_attributes,
            last_append_at: state.last_append_at,
            last_error: state.last_error.clone(),
        }
    }
}

/// The telemetry events of a run: a `script_run` per script that ran or reused its stored result, then the `run`
#[derive(Clone)]
pub(crate) struct RunTelemetry {
    telemetry: Rc<Telemetry>,
    span: TelemetrySpan,
    workbook_id: Option<Uuid>,
    /// What started the run: `script`, `execute_all`, `input` or `agent`
    trigger: &'static str,
    /// The spans of the scripts that started with their connectors, by file
    scripts: Rc<RefCell<HashMap<String, (TelemetrySpan, Option<&'static str>)>>>,
    counts: Rc<RunCounts>,
    /// Was the `run` recorded? The events of the run that follow are dropped.
    ended: Rc<Cell<bool>>,
}

/// What happened to the scripts of a run
#[derive(Default)]
struct RunCounts {
    ok: Cell<u32>,
    failed: Cell<u32>,
    cancelled: Cell<u32>,
    cached: Cell<u32>,
    not_run: Cell<u32>,
}

/// The code of a failure in a telemetry event, never its message
fn failure_code(kind: RunFailureKind) -> &'static str {
    match kind {
        RunFailureKind::Plan => "run.plan",
        RunFailureKind::Cancelled => "run.cancelled",
        RunFailureKind::Error => "run.error",
    }
}

impl RunTelemetry {
    /// A run that begins now
    pub fn begin(telemetry: &Rc<Telemetry>, workbook_id: &str, trigger: &'static str) -> RunTelemetry {
        RunTelemetry {
            span: telemetry.begin(None, None),
            telemetry: telemetry.clone(),
            workbook_id: parse_uuid(workbook_id),
            trigger,
            scripts: Default::default(),
            counts: Default::default(),
            ended: Default::default(),
        }
    }

    fn data(
        &self,
        outcome: Option<TelemetryOutcome>,
        attributes: serde_json::Map<String, serde_json::Value>,
    ) -> TelemetryEventData {
        TelemetryEventData { workbook_id: self.workbook_id, outcome, error_code: None, attributes }
    }

    /// An event of a script of the run, on the connector of the script
    pub fn script_event(&self, file: &str, event: &ScriptEvent, connector: Option<&'static str>) {
        if self.ended.get() {
            return;
        }
        let mut attributes = serde_json::Map::new();
        if let Some(connector) = connector {
            attributes.insert("connector".into(), connector.into());
        }
        let bump = |count: &Cell<u32>| count.set(count.get() + 1);
        let (outcome, error_code) = match event {
            ScriptEvent::Started => {
                let span = self.telemetry.begin(Some(&self.span), None);
                self.scripts.borrow_mut().insert(file.to_string(), (span, connector));
                return;
            }
            ScriptEvent::Planned { .. } => return,
            ScriptEvent::Skipped { .. } | ScriptEvent::Blocked { .. } => {
                bump(&self.counts.not_run);
                return;
            }
            ScriptEvent::Cached { .. } => {
                bump(&self.counts.cached);
                attributes.insert("cached".into(), true.into());
                (TelemetryOutcome::Ok, None)
            }
            ScriptEvent::Done { .. } => {
                bump(&self.counts.ok);
                (TelemetryOutcome::Ok, None)
            }
            ScriptEvent::Failed { failure } => {
                bump(&self.counts.failed);
                (TelemetryOutcome::Failed, Some(failure_code(failure.kind)))
            }
            ScriptEvent::Cancelled => {
                bump(&self.counts.cancelled);
                (TelemetryOutcome::Cancelled, None)
            }
        };
        // A script that never started, e.g. one that reused its stored result, is an event without a duration
        let span = self.scripts.borrow_mut().remove(file).map(|(span, _)| span);
        let span = span.unwrap_or_else(|| self.telemetry.begin(Some(&self.span), None));
        let mut data = self.data(Some(outcome), attributes);
        data.error_code = error_code.map(str::to_string);
        self.telemetry.end(span, "script_run", data);
    }

    /// The run ended
    pub fn finish(&self, result: &RunResult) {
        self.end(result.failure.as_ref().map(|failure| failure.kind));
    }

    /// The runtime shuts down and stopped the run: the scripts that started and the run end as cancelled now, so that
    /// the flush of the shutdown writes their events. The run settles later, when the platform calls fail.
    pub fn stop(&self) {
        let started: Vec<(String, Option<&'static str>)> =
            self.scripts.borrow().iter().map(|(file, (_, connector))| (file.clone(), *connector)).collect();
        for (file, connector) in started {
            self.script_event(&file, &ScriptEvent::Cancelled, connector);
        }
        self.end(Some(RunFailureKind::Cancelled));
    }

    /// Record the `run` once, by how it failed
    fn end(&self, failure: Option<RunFailureKind>) {
        if self.ended.replace(true) {
            return;
        }
        let (outcome, error_code) = match failure {
            None => (TelemetryOutcome::Ok, None),
            Some(RunFailureKind::Cancelled) => (TelemetryOutcome::Cancelled, None),
            Some(kind) => (TelemetryOutcome::Failed, Some(failure_code(kind))),
        };
        let counts = &self.counts;
        let mut attributes = serde_json::Map::new();
        attributes.insert("trigger".into(), self.trigger.into());
        let scripts = counts.ok.get() + counts.failed.get() + counts.cancelled.get() + counts.cached.get();
        attributes.insert("scripts".into(), (scripts + counts.not_run.get()).into());
        for (name, count) in [
            ("ok", &counts.ok),
            ("failed", &counts.failed),
            ("cancelled", &counts.cancelled),
            ("cached", &counts.cached),
            ("not_run", &counts.not_run),
        ] {
            attributes.insert(name.into(), count.get().into());
        }
        let mut data = self.data(Some(outcome), attributes);
        data.error_code = error_code.map(str::to_string);
        self.telemetry.end(self.span, "run", data);
    }
}
