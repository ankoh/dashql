use arrow_array::cast::AsArray;
use arrow_array::types::{Float64Type, TimestampMillisecondType, UInt32Type};
use arrow_array::{Array, RecordBatch};
use dashql_core_runtime::telemetry::{
    parse_uuid, telemetry_schema, TelemetryContext, TelemetryEventData, TelemetryOutcome, TelemetryRecorder,
    TELEMETRY_SEGMENT_BYTES,
};
use serde_json::{json, Map, Value};

/// The record batches of a telemetry file. A file whose last append stopped halfway ends with a message that doesn't
/// read: the batches before it count, the rest is ignored, as the readers of the files do.
#[derive(Debug, Default)]
struct TelemetryFile {
    batches: Vec<RecordBatch>,
    /// Whether the file ended with a message that didn't read
    torn: bool,
}

impl TelemetryFile {
    fn events(&self) -> usize {
        self.batches.iter().map(RecordBatch::num_rows).sum()
    }
}

/// Read the batches of a telemetry file
fn read_telemetry_file(bytes: &[u8]) -> TelemetryFile {
    let Ok(reader) = arrow_ipc::reader::StreamReader::try_new(std::io::Cursor::new(bytes), None) else {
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

const CLIENT: &str = "0193a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b";
const INSTANCE: &str = "0193a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2c";

fn recorder() -> TelemetryRecorder {
    TelemetryRecorder::new(
        TelemetryContext {
            client_id: parse_uuid(CLIENT).unwrap(),
            instance_id: parse_uuid(INSTANCE).unwrap(),
            app_version: "0.0.41".into(),
            build_mode: "production".into(),
            platform: "web".into(),
        },
        42,
    )
}

fn attributes(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(map) => map,
        _ => unreachable!(),
    }
}

fn strings(batch: &RecordBatch, column: &str) -> Vec<Option<String>> {
    batch.column_by_name(column).unwrap().as_string::<i32>().iter().map(|v| v.map(str::to_string)).collect()
}

fn indices(batch: &RecordBatch) -> Vec<u32> {
    batch.column_by_name("event_index").unwrap().as_primitive::<UInt32Type>().values().to_vec()
}

#[test]
fn flushes_append_to_one_stream() {
    let mut telemetry = recorder();
    telemetry.record(None, 1000.0, "view_shown", TelemetryEventData::default()).unwrap();
    telemetry.record(None, 1500.0, "visible", TelemetryEventData::default()).unwrap();
    let first = telemetry.flush().unwrap().unwrap().bytes;
    assert_eq!(telemetry.flush().unwrap(), None, "nothing pending, nothing to append");
    telemetry.record(None, 2000.0, "view_shown", TelemetryEventData::default()).unwrap();
    let second = telemetry.flush().unwrap().unwrap().bytes;

    // The second flush is a batch without the schema
    assert!(second.len() < first.len());
    let file = read_telemetry_file(&first);
    assert_eq!(file.events(), 2);
    assert!(!file.torn);

    let mut bytes = first.clone();
    bytes.extend_from_slice(&second);
    let file = read_telemetry_file(&bytes);
    assert!(!file.torn);
    assert_eq!(file.batches.len(), 2);
    assert_eq!(file.batches[0].schema(), telemetry_schema());
    let all: Vec<u32> = file.batches.iter().flat_map(indices).collect();
    assert_eq!(all, vec![0, 1, 2]);
    assert_eq!(strings(&file.batches[0], "kind"), vec![Some("view_shown".into()), Some("visible".into())]);
    assert_eq!(strings(&file.batches[0], "platform"), vec![Some("web".into()), Some("web".into())]);

    let statistics = telemetry.statistics();
    assert_eq!(statistics.recorded, 3);
    assert_eq!(statistics.flushed, 3);
    assert_eq!(statistics.flushes, 2);
    assert_eq!(statistics.flushed_bytes, (first.len() + second.len()) as u64);
}

#[test]
fn a_torn_append_keeps_the_batches_before_it() {
    let mut telemetry = recorder();
    telemetry.record(None, 1000.0, "view_shown", TelemetryEventData::default()).unwrap();
    let mut bytes = telemetry.flush().unwrap().unwrap().bytes;
    telemetry.record(None, 2000.0, "view_shown", TelemetryEventData::default()).unwrap();
    let second = telemetry.flush().unwrap().unwrap().bytes;
    bytes.extend_from_slice(&second[..second.len() / 2]);

    let file = read_telemetry_file(&bytes);
    assert!(file.torn);
    assert_eq!(file.events(), 1);

    let file = read_telemetry_file(&bytes[..10]);
    assert!(file.torn);
    assert_eq!(file.events(), 0);
    let file = read_telemetry_file(&[]);
    assert!(!file.torn);
    assert_eq!(file.events(), 0);
}

#[test]
fn spans_form_a_trace() {
    let mut telemetry = recorder();
    let run = telemetry.begin(None, 1000.0);
    let script = telemetry.begin(Some(&run), 1100.0);
    assert_eq!(script.trace_id, run.trace_id);
    assert_eq!(script.parent_span_id, Some(run.span_id));
    assert_ne!(script.span_id, run.span_id);
    // The child ends first and is written first, its parent follows
    telemetry
        .end(
            script,
            1600.0,
            "script_run",
            TelemetryEventData { outcome: Some(TelemetryOutcome::Ok), ..Default::default() },
        )
        .unwrap();
    telemetry
        .end(run, 2000.0, "run", TelemetryEventData { outcome: Some(TelemetryOutcome::Ok), ..Default::default() })
        .unwrap();
    let other = telemetry.begin(None, 3000.0);
    assert_ne!(other.trace_id, run.trace_id);

    let file = read_telemetry_file(&telemetry.flush().unwrap().unwrap().bytes);
    let batch = &file.batches[0];
    assert_eq!(indices(batch), vec![0, 1]);
    assert_eq!(strings(batch, "kind"), vec![Some("script_run".into()), Some("run".into())]);
    assert_eq!(strings(batch, "outcome"), vec![Some("ok".into()), Some("ok".into())]);
    let elapsed = batch.column_by_name("elapsed").unwrap().as_primitive::<Float64Type>();
    assert_eq!(elapsed.values().to_vec(), vec![0.5, 1.0]);
    let started = batch.column_by_name("event_timestamp").unwrap().as_primitive::<TimestampMillisecondType>();
    assert_eq!(started.values().to_vec(), vec![1100, 1000]);
    let parents = batch.column_by_name("parent_span_id").unwrap().as_fixed_size_binary();
    assert_eq!(parents.value(0), run.span_id);
    assert!(parents.is_null(1));
    let traces = batch.column_by_name("trace_id").unwrap().as_fixed_size_binary();
    assert_eq!(traces.value(0), traces.value(1));
}

#[test]
fn kinds_keep_only_their_attributes() {
    let mut telemetry = recorder();
    let data = TelemetryEventData {
        workbook_id: parse_uuid(CLIENT),
        attributes: attributes(json!({
            "connector": "trino",
            "rows": 12,
            "cached": true,
            "statement": "SELECT secret",
            "nested": { "a": 1 },
        })),
        ..Default::default()
    };
    telemetry.record(None, 1000.0, "script_run", data).unwrap();
    // `rows` is an attribute of script_run, an object never is
    telemetry
        .record(
            None,
            1000.0,
            "script_run",
            TelemetryEventData { attributes: attributes(json!({ "rows": [1] })), ..Default::default() },
        )
        .unwrap();
    assert_eq!(telemetry.statistics().dropped_attributes, 3);

    let file = read_telemetry_file(&telemetry.flush().unwrap().unwrap().bytes);
    let batch = &file.batches[0];
    let recorded: Value = serde_json::from_str(strings(batch, "attributes")[0].as_deref().unwrap()).unwrap();
    assert_eq!(recorded, json!({ "connector": "trino", "rows": 12, "cached": true }));
    assert_eq!(strings(batch, "attributes")[1], None);
    let workbooks = batch.column_by_name("workbook_id").unwrap().as_fixed_size_binary();
    assert_eq!(workbooks.value(0), parse_uuid(CLIENT).unwrap());
    assert!(workbooks.is_null(1));
}

#[test]
fn an_unknown_kind_is_refused() {
    let mut telemetry = recorder();
    assert!(telemetry.record(None, 1000.0, "query_text", TelemetryEventData::default()).is_err());
    assert_eq!(telemetry.pending(), 0);
    assert_eq!(telemetry.statistics().recorded, 0);
}

#[test]
fn the_schema_marks_ids_and_json() {
    let schema = telemetry_schema();
    let extension = |name: &str| schema.field_with_name(name).unwrap().metadata().get("ARROW:extension:name").cloned();
    assert_eq!(extension("client_id").as_deref(), Some("arrow.uuid"));
    assert_eq!(extension("workbook_id").as_deref(), Some("arrow.uuid"));
    assert_eq!(extension("attributes").as_deref(), Some("arrow.json"));
    assert_eq!(extension("trace_id"), None);
}

#[test]
fn uuids_parse_from_their_text() {
    let id = parse_uuid("00112233-4455-6677-8899-aabbccddeeff").unwrap();
    assert_eq!(id, [0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff]);
    assert_eq!(parse_uuid("00112233-4455-6677-8899-AABBCCDDEEFF"), Some(id));
    assert_eq!(parse_uuid("00112233445566778899aabbccddeeff"), None);
    assert_eq!(parse_uuid("00112233-4455-6677-8899-aabbccddeef"), None);
    assert_eq!(parse_uuid("+0112233-4455-6677-8899-aabbccddeeff"), None);
    assert_eq!(parse_uuid("00112233_4455-6677-8899-aabbccddeeff"), None);
}

#[test]
fn a_full_segment_starts_the_next_one() {
    let mut telemetry = recorder();
    let mut segments: Vec<Vec<u8>> = Vec::new();
    let mut index = 0;
    // Events with long attributes fill a segment in a few flushes
    let browser = "x".repeat(64 * 1024);
    while segments.len() < 3 {
        for _ in 0..4 {
            let attributes = attributes(json!({ "browser": browser }));
            telemetry
                .record(None, 1000.0, "instance_started", TelemetryEventData { attributes, ..Default::default() })
                .unwrap();
        }
        let flush = telemetry.flush().unwrap().unwrap();
        let segment = flush.segment as usize;
        assert!(segment == segments.len() || segment + 1 == segments.len(), "segments count up by one");
        if segment == segments.len() {
            segments.push(Vec::new());
        }
        segments[segment].extend_from_slice(&flush.bytes);
        index += 4;
    }
    assert_eq!(telemetry.statistics().segment, 2);
    // Every segment is a stream of its own with the schema, the indices go on across them
    let mut indices_seen = Vec::new();
    for (i, bytes) in segments.iter().enumerate() {
        let file = read_telemetry_file(bytes);
        assert!(!file.torn);
        assert_eq!(file.batches[0].schema(), telemetry_schema());
        if i < 2 {
            assert!(bytes.len() as u64 >= TELEMETRY_SEGMENT_BYTES, "a segment is done once it reached the size");
            assert!(
                (bytes.len() as u64) < TELEMETRY_SEGMENT_BYTES + 512 * 1024,
                "the flush after that starts the next one"
            );
        }
        indices_seen.extend(file.batches.iter().flat_map(indices));
    }
    assert_eq!(indices_seen, (0..index).collect::<Vec<u32>>());
}
