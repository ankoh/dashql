//! Anonymous telemetry events of an instance of the app, see `docs/wip/telemetry.md`.
//!
//! The recorder collects the events of one instance: the services of the runtime and the page record them, each as a
//! span of a trace. A flush encodes the events since the last one as a record batch of an Arrow IPC stream, the host
//! appends the bytes to the current segment of the instance, `telemetry/<instance>.<segment>.arrows`. The first flush of a
//! segment starts with the schema, so a segment is a stream without an end-of-stream marker that grows by appends. A
//! segment that reached `TELEMETRY_SEGMENT_BYTES` is done, the next flush starts the next one: the host can remove the
//! segments that are done to keep the telemetry folder small.
//!
//! An event holds ids, kinds, counts, sizes and durations, never text of the user: every kind has a fixed list of
//! attributes, and the recorder drops the others.

use std::io::Cursor;
use std::sync::Arc;

use arrow_array::builder::{
    FixedSizeBinaryBuilder, Float64Builder, StringBuilder, TimestampMillisecondBuilder, UInt32Builder,
};
use arrow_array::{ArrayRef, RecordBatch};
use arrow_schema::{ArrowError, DataType, Field, Schema, SchemaRef, TimeUnit};
use dashql_core::error::{Error, Result};
use serde_json::{Map, Value};

/// How long the events wait for their flush after the first event since the last flush, in milliseconds
pub const TELEMETRY_FLUSH_DELAY_MS: f64 = 5000.0;

/// The size from which a segment is done, the next flush starts the next segment
pub const TELEMETRY_SEGMENT_BYTES: u64 = 1 << 20;

/// A UUID as its 16 bytes
pub type Uuid = [u8; 16];
/// The id of a trace, as in W3C Trace Context
pub type TraceId = [u8; 16];
/// The id of a span, as in W3C Trace Context
pub type SpanId = [u8; 8];

/// What every event of an instance shares
#[derive(Clone, Debug, PartialEq)]
pub struct TelemetryContext {
    /// The client, the same for every instance of a browser profile or a desktop app
    pub client_id: Uuid,
    /// The instance, a page load of a tab or a window of the desktop app
    pub instance_id: Uuid,
    pub app_version: String,
    /// `production` or `development`
    pub build_mode: String,
    /// `web`, `tauri-macos`, `tauri-ios` or `electron`
    pub platform: String,
}

/// How an event that can fail ended
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TelemetryOutcome {
    Ok,
    Failed,
    Cancelled,
}

impl TelemetryOutcome {
    pub fn name(self) -> &'static str {
        match self {
            TelemetryOutcome::Ok => "ok",
            TelemetryOutcome::Failed => "failed",
            TelemetryOutcome::Cancelled => "cancelled",
        }
    }

    pub fn from_name(name: &str) -> Option<Self> {
        match name {
            "ok" => Some(TelemetryOutcome::Ok),
            "failed" => Some(TelemetryOutcome::Failed),
            "cancelled" => Some(TelemetryOutcome::Cancelled),
            _ => None,
        }
    }
}

/// The kinds of events, each with the attributes it may carry. A kind keeps its meaning: a change of what it measures
/// is a new kind.
pub const TELEMETRY_KINDS: &[(&str, &[&str])] = &[
    ("instance_started", &["browser", "browser_version", "os", "width_class", "cores", "memory_gb", "storage_version"]),
    ("setup_step", &["step"]),
    ("setup_done", &["workbooks"]),
    ("visible", &[]),
    ("view_shown", &["view"]),
    ("workbook_opened", &["origin", "scripts", "attachments", "results", "cloud_workbook_id", "cloud_version_id"]),
    ("workbook_created", &[]),
    ("workbook_deleted", &[]),
    (
        "workbook_imported",
        &["format", "file_bytes", "scripts", "attachments", "results", "cloud_workbook_id", "cloud_version_id"],
    ),
    ("workbook_exported", &["format", "file_bytes", "scripts", "attachments", "results"]),
    ("workbook_published", &["data_bytes", "results_included", "cloud_workbook_id", "cloud_version_id"]),
    ("run", &["trigger", "scripts", "ok", "failed", "cancelled", "cached", "not_run"]),
    ("script_run", &["connector", "statements", "rows", "result_bytes", "cached"]),
    ("connection_login", &["connector"]),
    ("catalog_refresh", &["connector", "tables", "columns"]),
    ("agent_question", &["tool_calls"]),
];

/// The name of a connector in the attributes of an event, the embedded Hyper apart from a Hyper server
pub fn telemetry_connector_name(connector: crate::connections::ConnectorType, embedded: bool) -> &'static str {
    use crate::connections::ConnectorType;
    match connector {
        ConnectorType::Hyper if embedded => "hyper_wasm",
        ConnectorType::Hyper => "hyper",
        ConnectorType::SalesforceDataCloud => "salesforce_data_cloud",
        ConnectorType::Trino => "trino",
        ConnectorType::Dbcom => "dbcom",
    }
}

/// The attributes that a kind may carry, None for a kind that isn't one
pub fn telemetry_kind_attributes(kind: &str) -> Option<&'static [&'static str]> {
    TELEMETRY_KINDS.iter().find(|(name, _)| *name == kind).map(|(_, attributes)| *attributes)
}

/// A span that began: the trace it belongs to, its id, its parent and when it began
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TelemetrySpan {
    pub trace_id: TraceId,
    pub span_id: SpanId,
    pub parent_span_id: Option<SpanId>,
    /// When the span began, milliseconds since the epoch
    pub started_at: f64,
}

/// What an event says beyond its span
#[derive(Clone, Debug, Default, PartialEq)]
pub struct TelemetryEventData {
    /// The local workbook that the event belongs to
    pub workbook_id: Option<Uuid>,
    pub outcome: Option<TelemetryOutcome>,
    /// Why the event failed, e.g. `connection.auth`
    pub error_code: Option<String>,
    /// The attributes of the kind
    pub attributes: Map<String, Value>,
}

/// An event that waits for the next flush
#[derive(Clone, Debug, PartialEq)]
struct PendingEvent {
    event_index: u32,
    span: TelemetrySpan,
    /// Seconds
    elapsed: f64,
    kind: &'static str,
    data: TelemetryEventData,
}

/// What the recorder did so far, for the internals of the app
#[derive(Clone, Debug, Default, PartialEq)]
pub struct TelemetryRecorderStatistics {
    /// Events recorded
    pub recorded: u32,
    /// Events that a flush encoded
    pub flushed: u32,
    /// The bytes of the flushes, the size of the segments once the host appended them
    pub flushed_bytes: u64,
    /// Flushes
    pub flushes: u32,
    /// The current segment, counting from 0
    pub segment: u32,
    /// Attributes dropped because their kind doesn't have them
    pub dropped_attributes: u32,
}

/// The ids of traces and spans: SplitMix64 from a seed of the host. They need to be unique, not secret.
#[derive(Clone, Debug)]
struct IdGenerator(u64);

impl IdGenerator {
    fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn span_id(&mut self) -> SpanId {
        // W3C Trace Context forbids the id of zeros
        loop {
            let id = self.next_u64();
            if id != 0 {
                return id.to_be_bytes();
            }
        }
    }

    fn trace_id(&mut self) -> TraceId {
        let mut id = [0; 16];
        id[..8].copy_from_slice(&self.span_id());
        id[8..].copy_from_slice(&self.next_u64().to_be_bytes());
        id
    }
}

/// The events of an instance
#[derive(Debug)]
pub struct TelemetryRecorder {
    context: TelemetryContext,
    ids: IdGenerator,
    next_index: u32,
    pending: Vec<PendingEvent>,
    /// The bytes of the current segment, 0 before its first flush wrote the schema
    segment_bytes: u64,
    statistics: TelemetryRecorderStatistics,
}

/// The bytes of a flush and the segment they go to
#[derive(Clone, Debug, PartialEq)]
pub struct TelemetryFlush {
    pub segment: u32,
    pub bytes: Vec<u8>,
}

impl TelemetryRecorder {
    /// A recorder of an instance, the ids of its spans come from the seed
    pub fn new(context: TelemetryContext, seed: u64) -> Self {
        Self {
            context,
            ids: IdGenerator(seed),
            next_index: 0,
            pending: Vec::new(),
            segment_bytes: 0,
            statistics: TelemetryRecorderStatistics::default(),
        }
    }

    pub fn context(&self) -> &TelemetryContext {
        &self.context
    }

    pub fn statistics(&self) -> &TelemetryRecorderStatistics {
        &self.statistics
    }

    /// Events that wait for the next flush
    pub fn pending(&self) -> usize {
        self.pending.len()
    }

    /// Begin a span at a time in milliseconds since the epoch: a child of the parent, or the first span of a new trace
    pub fn begin(&mut self, parent: Option<&TelemetrySpan>, now: f64) -> TelemetrySpan {
        let span_id = self.ids.span_id();
        match parent {
            Some(parent) => TelemetrySpan {
                trace_id: parent.trace_id,
                span_id,
                parent_span_id: Some(parent.span_id),
                started_at: now,
            },
            None => TelemetrySpan { trace_id: self.ids.trace_id(), span_id, parent_span_id: None, started_at: now },
        }
    }

    /// Record the event of a span that ended at a time in milliseconds since the epoch. The event gets the next index,
    /// the attributes that its kind doesn't have are dropped. Fails for a kind that isn't one.
    pub fn end(&mut self, span: TelemetrySpan, now: f64, kind: &str, mut data: TelemetryEventData) -> Result<u32> {
        let Some((kind, allowed)) = TELEMETRY_KINDS.iter().find(|(name, _)| *name == kind) else {
            return Err(Error::invalid_argument(format!("{kind} is no kind of telemetry event")));
        };
        let before = data.attributes.len();
        data.attributes.retain(|name, value| allowed.contains(&name.as_str()) && is_plain_value(value));
        self.statistics.dropped_attributes += (before - data.attributes.len()) as u32;
        let event_index = self.next_index;
        self.next_index += 1;
        self.statistics.recorded += 1;
        let elapsed = ((now - span.started_at) / 1000.0).max(0.0);
        self.pending.push(PendingEvent { event_index, span, elapsed, kind, data });
        Ok(event_index)
    }

    /// Record an event without a duration, a span of length zero
    pub fn record(
        &mut self,
        parent: Option<&TelemetrySpan>,
        now: f64,
        kind: &str,
        data: TelemetryEventData,
    ) -> Result<u32> {
        let span = self.begin(parent, now);
        self.end(span, now, kind, data)
    }

    /// The bytes to append to the current segment of the instance: the schema message at the first flush of a segment,
    /// then a record batch of the pending events. A segment that reached `TELEMETRY_SEGMENT_BYTES` is done, the flush starts
    /// the next one. None without pending events.
    pub fn flush(&mut self) -> Result<Option<TelemetryFlush>> {
        if self.pending.is_empty() {
            return Ok(None);
        }
        let batch = self.batch()?;
        if self.segment_bytes >= TELEMETRY_SEGMENT_BYTES {
            self.statistics.segment += 1;
            self.segment_bytes = 0;
        }
        let schema = telemetry_schema();
        let mut writer = arrow_ipc::writer::StreamWriter::try_new(Vec::new(), &schema)
            .map_err(arrow_error("the telemetry schema"))?;
        let schema_len = writer.get_ref().len();
        writer.write(&batch).map_err(arrow_error("the telemetry events"))?;
        // Never finished: a stream that ends without its marker can grow by appends
        let start = if self.segment_bytes > 0 { schema_len } else { 0 };
        let bytes = writer.get_ref().get(start..).unwrap_or_default().to_vec();
        self.segment_bytes += bytes.len() as u64;
        self.statistics.flushed += self.pending.len() as u32;
        self.statistics.flushed_bytes += bytes.len() as u64;
        self.statistics.flushes += 1;
        self.pending.clear();
        Ok(Some(TelemetryFlush { segment: self.statistics.segment, bytes }))
    }

    /// The pending events as a record batch of the telemetry schema
    fn batch(&self) -> Result<RecordBatch> {
        let n = self.pending.len();
        let mut client_id = FixedSizeBinaryBuilder::with_capacity(n, 16);
        let mut instance_id = FixedSizeBinaryBuilder::with_capacity(n, 16);
        let mut event_index = UInt32Builder::with_capacity(n);
        let mut trace_id = FixedSizeBinaryBuilder::with_capacity(n, 16);
        let mut span_id = FixedSizeBinaryBuilder::with_capacity(n, 8);
        let mut parent_span_id = FixedSizeBinaryBuilder::with_capacity(n, 8);
        let mut event_timestamp = TimestampMillisecondBuilder::with_capacity(n).with_timezone("UTC");
        let mut elapsed = Float64Builder::with_capacity(n);
        let mut app_version = StringBuilder::new();
        let mut build_mode = StringBuilder::new();
        let mut platform = StringBuilder::new();
        let mut kind = StringBuilder::new();
        let mut workbook_id = FixedSizeBinaryBuilder::with_capacity(n, 16);
        let mut outcome = StringBuilder::new();
        let mut error_code = StringBuilder::new();
        let mut attributes = StringBuilder::new();
        let error = arrow_error("a telemetry event");
        for event in &self.pending {
            client_id.append_value(self.context.client_id).map_err(&error)?;
            instance_id.append_value(self.context.instance_id).map_err(&error)?;
            event_index.append_value(event.event_index);
            trace_id.append_value(event.span.trace_id).map_err(&error)?;
            span_id.append_value(event.span.span_id).map_err(&error)?;
            match event.span.parent_span_id {
                Some(parent) => parent_span_id.append_value(parent).map_err(&error)?,
                None => parent_span_id.append_null(),
            }
            event_timestamp.append_value(event.span.started_at.floor() as i64);
            elapsed.append_value(event.elapsed);
            app_version.append_value(&self.context.app_version);
            build_mode.append_value(&self.context.build_mode);
            platform.append_value(&self.context.platform);
            kind.append_value(event.kind);
            match event.data.workbook_id {
                Some(id) => workbook_id.append_value(id).map_err(&error)?,
                None => workbook_id.append_null(),
            }
            outcome.append_option(event.data.outcome.map(TelemetryOutcome::name));
            error_code.append_option(event.data.error_code.as_deref());
            if event.data.attributes.is_empty() {
                attributes.append_null();
            } else {
                attributes.append_value(Value::Object(event.data.attributes.clone()).to_string());
            }
        }
        let columns: Vec<ArrayRef> = vec![
            Arc::new(client_id.finish()),
            Arc::new(instance_id.finish()),
            Arc::new(event_index.finish()),
            Arc::new(trace_id.finish()),
            Arc::new(span_id.finish()),
            Arc::new(parent_span_id.finish()),
            Arc::new(event_timestamp.finish()),
            Arc::new(elapsed.finish()),
            Arc::new(app_version.finish()),
            Arc::new(build_mode.finish()),
            Arc::new(platform.finish()),
            Arc::new(kind.finish()),
            Arc::new(workbook_id.finish()),
            Arc::new(outcome.finish()),
            Arc::new(error_code.finish()),
            Arc::new(attributes.finish()),
        ];
        RecordBatch::try_new(telemetry_schema(), columns).map_err(error)
    }
}

/// A value of an attribute: a string, a number or a boolean, never an object or an array that could hide text
fn is_plain_value(value: &Value) -> bool {
    matches!(value, Value::String(_) | Value::Number(_) | Value::Bool(_))
}

fn arrow_error(context: &str) -> impl Fn(ArrowError) -> Error + '_ {
    move |e| Error::invalid_argument(format!("{context}: {e}"))
}

/// A field with a canonical extension type of Arrow, e.g. `arrow.uuid`
fn extension_field(name: &str, data_type: DataType, nullable: bool, extension: &str) -> Field {
    Field::new(name, data_type, nullable).with_metadata(std::collections::HashMap::from([
        ("ARROW:extension:name".to_string(), extension.to_string()),
        ("ARROW:extension:metadata".to_string(), String::new()),
    ]))
}

/// The schema of the telemetry events, the columns of the cloud table without `uploaded_at`
pub fn telemetry_schema() -> SchemaRef {
    let uuid =
        |name: &str, nullable: bool| extension_field(name, DataType::FixedSizeBinary(16), nullable, "arrow.uuid");
    Arc::new(Schema::new(vec![
        uuid("client_id", false),
        uuid("instance_id", false),
        Field::new("event_index", DataType::UInt32, false),
        Field::new("trace_id", DataType::FixedSizeBinary(16), false),
        Field::new("span_id", DataType::FixedSizeBinary(8), false),
        Field::new("parent_span_id", DataType::FixedSizeBinary(8), true),
        Field::new("event_timestamp", DataType::Timestamp(TimeUnit::Millisecond, Some("UTC".into())), false),
        Field::new("elapsed", DataType::Float64, false),
        Field::new("app_version", DataType::Utf8, false),
        Field::new("build_mode", DataType::Utf8, false),
        Field::new("platform", DataType::Utf8, false),
        Field::new("kind", DataType::Utf8, false),
        uuid("workbook_id", true),
        Field::new("outcome", DataType::Utf8, true),
        Field::new("error_code", DataType::Utf8, true),
        extension_field("attributes", DataType::Utf8, true, "arrow.json"),
    ]))
}

/// The record batches of a telemetry file. A file whose last append stopped halfway ends with a message that doesn't
/// read: the batches before it count, the rest is ignored.
#[derive(Debug, Default)]
pub struct TelemetryFile {
    pub batches: Vec<RecordBatch>,
    /// Whether the file ended with a message that didn't read
    pub torn: bool,
}

impl TelemetryFile {
    pub fn events(&self) -> usize {
        self.batches.iter().map(RecordBatch::num_rows).sum()
    }
}

/// Read the batches of a telemetry file
pub fn read_telemetry_file(bytes: &[u8]) -> TelemetryFile {
    let Ok(reader) = arrow_ipc::reader::StreamReader::try_new(Cursor::new(bytes), None) else {
        return TelemetryFile { batches: Vec::new(), torn: !bytes.is_empty() };
    };
    let mut file = TelemetryFile::default();
    for batch in reader {
        match batch {
            Ok(batch) => file.batches.push(batch),
            Err(_) => {
                file.torn = true;
                break;
            }
        }
    }
    file
}

/// The bytes of a UUID in its text form with dashes, None for another text
pub fn parse_uuid(text: &str) -> Option<Uuid> {
    let bytes = text.as_bytes();
    if bytes.len() != 36 {
        return None;
    }
    let mut id = [0; 16];
    let mut nibble = 0;
    for (i, byte) in bytes.iter().enumerate() {
        if matches!(i, 8 | 13 | 18 | 23) {
            if *byte != b'-' {
                return None;
            }
            continue;
        }
        let value = (*byte as char).to_digit(16)? as u8;
        let byte = id.get_mut(nibble / 2)?;
        *byte |= if nibble % 2 == 0 { value << 4 } else { value };
        nibble += 1;
    }
    Some(id)
}
