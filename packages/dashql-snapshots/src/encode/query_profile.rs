//! The query profile snapshots:
//! - profiles/hyper/tests: the structure of Hyper plans (and the state of analyzed plans)
//! - profiles/progress: a Hyper plan, input events, and the output events of the rollups
//! - profiles/trino/progress: recorded Trino statement polls through the Trino adapter
//! - profiles/trino/plans: recorded Trino plans, with the statement polls on top, laid out top-down or left-to-right
//!   (`layout`)

use super::Map;
use crate::yaml::{int, YamlExt};
use crate::SNAPSHOT_ROOT;
use dashql_buffers::profile as fb;
use dashql_core_profile::{ProfileInputEvent, QueryProfile};
use yaml_rust2::Yaml;

/// The layout config of the query profile snapshots
fn snapshot_config() -> fb::ProfileLayoutConfig {
    let mut config = fb::ProfileLayoutConfig::default();
    config.set_level_height(64.0);
    config.set_node_height(32.0);
    config.set_node_margin_horizontal(20.0);
    config.set_node_padding_left(8.0);
    config.set_node_padding_right(8.0);
    config.set_icon_width(14.0);
    config.set_icon_margin_right(8.0);
    config.set_max_label_chars(20);
    config.set_width_per_label_char(8.5);
    config.set_node_min_width(0.0);
    config
}

/// The layout config of a snapshot case with an optional `layout` (`top-down` by default, or `left-to-right`)
fn snapshot_config_with_layout(layout: &str) -> Result<fb::ProfileLayoutConfig, String> {
    let mut config = snapshot_config();
    match layout {
        "" | "top-down" => {}
        "left-to-right" => {
            config.set_node_margin_vertical(12.0);
            config.set_orientation(fb::ProfileLayoutOrientation::LEFT_TO_RIGHT);
        }
        other => return Err(format!("unknown layout {other}")),
    }
    Ok(config)
}

/// Format a double with six decimals (`%f`)
fn to_string(v: f64) -> String {
    format!("{v:.6}")
}

/// A string of the dictionary, None for u32::MAX
fn string<'a>(vm: &fb::QueryProfile<'a>, id: u32) -> Option<&'a str> {
    (id != u32::MAX).then(|| vm.string_dictionary().unwrap().get(id as usize))
}

/// The name of an operator kind
fn kind_name(kind: fb::ProfileOperatorKind) -> String {
    kind.variant_name().unwrap_or("UNKNOWN").to_lowercase().replace('_', "-")
}

/// Encode an operator and its children depth-first
fn encode_operator(vm: &fb::QueryProfile, oid: u32) -> Yaml {
    let op = vm.operators().unwrap().get(oid as usize);
    let mut out = Map::new();
    out.int("id", oid.into());
    if let Some(engine_id) = string(vm, op.engine_id()) {
        out.text("engine-id", engine_id);
    }
    let parent_path = string(vm, op.parent_path()).unwrap_or("");
    if !parent_path.is_empty() {
        out.text("path", parent_path);
    }
    out.text("type", string(vm, op.type_name()).unwrap_or(""));
    if op.kind() != fb::ProfileOperatorKind::OTHER {
        out.text("kind", &kind_name(op.kind()));
    }
    if let Some(label) = string(vm, op.label()).filter(|l| !l.is_empty()) {
        out.text("label", label);
    }
    let loc = op.source_location();
    if loc.length() > 0 {
        out.text("loc", &format!("{}..{}", loc.offset(), loc.offset() + loc.length()));
    }
    if op.parent() != u32::MAX {
        out.int("parent", op.parent().into());
    }
    if !op.estimated_rows().is_nan() {
        out.insert("estimated-rows", Yaml::Real(op.estimated_rows().to_string()));
    }
    let rect = op.layout_rect();
    out.insert("position", Yaml::Array(vec![Yaml::Real(to_string(rect.x())), Yaml::Real(to_string(rect.y()))]));
    if op.children_count() > 0 {
        let children = (0..op.children_count()).map(|i| encode_operator(vm, op.children_begin() + i)).collect();
        out.insert("children", Yaml::Array(children));
    }
    out.into_yaml()
}

/// The name of a slot role
fn role_name(role: fb::ProfileSlotRole) -> String {
    role.variant_name().unwrap_or("UNKNOWN").to_lowercase()
}

/// Encode a packed query profile: the sections `fragments`, `operators`,
/// `operator-edges` and `pipelines`
fn encode_query_profile(buffer: &[u8]) -> Map {
    let vm = flatbuffers::root::<fb::QueryProfile>(buffer).expect("valid query profile");
    let roots = vm.root_operators().unwrap();
    let fragment_operators = vm.fragment_operators().unwrap();
    let slots = vm.slots().unwrap();
    let mut root = Map::new();

    let mut out_fragments = Vec::new();
    for (f, fragment) in vm.fragments().unwrap().iter().enumerate() {
        let mut out = Map::new();
        out.int("id", f as i64);
        if let Some(engine_id) = string(&vm, fragment.engine_id()) {
            out.text("engine-id", engine_id);
        }
        if fragment.parent_fragment() != u32::MAX {
            out.int("parent", fragment.parent_fragment().into());
        }
        if fragment.root_operator() != u32::MAX {
            out.int("root", fragment.root_operator().into());
        }
        if fragment.hidden() != 0 {
            out.boolean("hidden", true);
        }
        let operators = (0..fragment.operator_count())
            .map(|i| int(fragment_operators.get((fragment.operators_begin() + i) as usize)))
            .collect();
        out.insert("operators", Yaml::Array(operators));
        out_fragments.push(out.into_yaml());
    }
    root.insert("fragments", Yaml::Array(out_fragments));
    root.insert("operators", Yaml::Array(roots.iter().map(|r| encode_operator(&vm, r)).collect()));

    let mut out_edges = Vec::new();
    for edge in vm.operator_edges().unwrap() {
        let mut out = Map::new();
        out.int("child", edge.child().into());
        out.int("parent", edge.parent().into());
        out.int("port-index", edge.port_index().into());
        out.int("port-count", edge.port_count().into());
        if edge.slot() != u32::MAX {
            out.int("slot", edge.slot().into());
        }
        out_edges.push(out.into_yaml());
    }
    root.insert("operator-edges", Yaml::Array(out_edges));

    let mut out_pipelines = Vec::new();
    for (p, pipeline) in vm.pipelines().unwrap().iter().enumerate() {
        let mut out = Map::new();
        out.int("id", p as i64);
        if let Some(engine_id) = string(&vm, pipeline.engine_id()) {
            out.text("engine-id", engine_id);
        }
        if pipeline.fragment() != u32::MAX {
            out.int("fragment", pipeline.fragment().into());
        }
        let mut out_slots = Vec::new();
        for s in pipeline.slots_begin()..pipeline.slots_begin() + pipeline.slot_count() {
            let slot = slots.get(s as usize);
            let mut out_slot = Map::new();
            out_slot.int("slot", s.into());
            out_slot.int("operator", slot.operator().into());
            out_slot.text("role", &role_name(slot.role()));
            out_slots.push(out_slot.into_yaml());
        }
        out.insert("slots", Yaml::Array(out_slots));
        out_pipelines.push(out.into_yaml());
    }
    root.insert("pipelines", Yaml::Array(out_pipelines));
    root
}

/// The names of the statistics fields in snapshots, in the order of the `ProfileStatsField` bits
const STATS_FIELDS: [&str; 13] = [
    "started-at",
    "finished-at",
    "tuples-in",
    "tuples-out",
    "bytes-in",
    "bytes-out",
    "cpu-time-us",
    "wall-time-us",
    "blocked-time-us",
    "memory-bytes",
    "spilled-bytes",
    "work-done",
    "work-total",
];

/// Encode the structure of the Hyper plan `input`, plus `events` (the execution state as snapshot events) if the plan
/// is analyzed
pub fn complete_hyper(case: &mut Yaml) -> Result<(), String> {
    // The plan is not trimmed
    let input = case.text("input");
    let mut view_model = QueryProfile::new();
    view_model.parse_hyper_plan(input.as_bytes()).map_err(|e| format!("cannot parse plan: {e:?}"))?;
    view_model.configure(&snapshot_config());
    view_model.compute_layout();
    case.set("input", Yaml::String(input));
    case.extend(encode_query_profile(&view_model.pack_buffer()).into_yaml());
    let events = view_model.snapshot_events();
    if !events.is_empty() {
        case.set("events", encode_profile_events(&view_model.pack_events(&events)));
    }
    Ok(())
}

/// Load the Hyper plan `plan`, replay the input events `events` (a JSON array) and encode the output events of all
/// batches (`updates`)
pub fn complete_progress(case: &mut Yaml) -> Result<(), String> {
    let (plan, events) = (case.text("plan"), case.text("events"));
    let mut view_model = QueryProfile::new();
    view_model.parse_hyper_plan(plan.as_bytes()).map_err(|e| format!("cannot parse plan: {e:?}"))?;
    let inputs: Vec<ProfileInputEvent> = serde_json::from_str(&events).map_err(|e| format!("invalid events: {e}"))?;
    let updates = view_model.replay(&inputs);
    case.set("plan", Yaml::String(plan));
    case.set("events", Yaml::String(events));
    case.set("updates", encode_profile_events(&view_model.pack_events(&updates)));
    Ok(())
}

/// Read the recording of a case (tests/snapshots/profiles/trino/recordings/, written by //tests/trino:trino_recorder)
fn read_recording(case: &Yaml) -> Result<serde_json::Value, String> {
    let path = format!("{SNAPSHOT_ROOT}/profiles/trino/recordings/{}.json", case.text("recording"));
    let text = std::fs::read_to_string(&path).map_err(|e| format!("cannot read {path}: {e}"))?;
    serde_json::from_str(&text).map_err(|e| format!("{path}: {e}"))
}

/// Replay the `/v1/statement` responses of a recording through the statement adapter: `fragments` are the registered
/// stages, `updates` the output events of all polls (the time is the elapsed time of the poll)
pub fn complete_trino_progress(case: &mut Yaml) -> Result<(), String> {
    let recording = read_recording(case)?;
    let responses = recording["statementResponses"].as_array().ok_or("recording without statement responses")?;
    let mut view_model = QueryProfile::new();
    view_model.start_query(fb::ProfileEngine::TRINO);
    let mut updates = Vec::new();
    for response in responses {
        let Some(stats) = response["body"].get("stats") else { continue };
        let time = response["elapsedMs"].as_u64().unwrap_or(0);
        let stats = serde_json::to_vec(stats).expect("a JSON value always serializes");
        updates.extend(view_model.apply_trino_statement_stats(&stats, time).map_err(|e| e.to_string())?);
    }
    let structure = encode_query_profile(&view_model.pack_buffer()).into_yaml();
    case.set("fragments", structure.get("fragments").ok_or("no fragments")?.clone());
    case.set("updates", encode_profile_events(&view_model.pack_events(&updates)));
    Ok(())
}

/// Parse the plan of a recording, from the EXPLAIN plan (`source: explain`) or the stage plans of the final QueryInfo
/// (`source: query-info`), lay it out, and replay the statement polls and QueryInfo samples on top (`updates`), in the
/// order they arrived. The plan grows top-down unless `layout` is `left-to-right`.
pub fn complete_trino(case: &mut Yaml) -> Result<(), String> {
    let recording = read_recording(case)?;
    let plan = match case.text("source").as_str() {
        "explain" => recording["explain"].clone(),
        "query-info" => {
            let infos = recording["queryInfos"].as_array().ok_or("recording without query infos")?;
            infos.last().ok_or("recording without query infos")?["body"].clone()
        }
        source => return Err(format!("unknown plan source {source}")),
    };
    let mut profile = QueryProfile::new();
    let plan = serde_json::to_vec(&plan).expect("a JSON value always serializes");
    profile.parse_trino_plan(&plan).map_err(|e| format!("cannot parse plan: {e:?}"))?;
    profile.configure(&snapshot_config_with_layout(&case.text("layout"))?);
    profile.compute_layout();
    // Replay the statement polls and the QueryInfo samples in the order they arrived
    let mut payloads: Vec<(u64, bool, Vec<u8>)> = Vec::new();
    for response in recording["statementResponses"].as_array().ok_or("recording without statement responses")? {
        let Some(stats) = response["body"].get("stats") else { continue };
        let stats = serde_json::to_vec(stats).expect("a JSON value always serializes");
        payloads.push((response["elapsedMs"].as_u64().unwrap_or(0), false, stats));
    }
    for sample in recording["queryInfos"].as_array().ok_or("recording without query infos")? {
        let info = serde_json::to_vec(&sample["body"]).expect("a JSON value always serializes");
        payloads.push((sample["elapsedMs"].as_u64().unwrap_or(0), true, info));
    }
    payloads.sort_by_key(|(time, query_info, _)| (*time, *query_info));
    let mut updates = Vec::new();
    for (time, query_info, payload) in payloads {
        let applied = if query_info {
            profile.apply_trino_query_info(&payload, time)
        } else {
            profile.apply_trino_statement_stats(&payload, time)
        };
        updates.extend(applied.map_err(|e| e.to_string())?);
    }
    case.extend(encode_query_profile(&profile.pack_buffer()).into_yaml());
    case.set("updates", encode_profile_events(&profile.pack_events(&updates)));
    Ok(())
}

/// Encode packed `QueryProfileEvents`: one entry per update with its status and reported statistics
fn encode_profile_events(buffer: &[u8]) -> Yaml {
    let events = flatbuffers::root::<fb::QueryProfileEvents>(buffer).expect("valid plan events");
    let mut out = Vec::new();
    for event in events.events().unwrap() {
        let mut entry = Map::new();
        entry.int("time", event.event_time() as i64);
        entry.text("entity", &event.entity().variant_name().unwrap_or("UNKNOWN").to_lowercase());
        if event.entity() != fb::ProfileEntity::QUERY {
            entry.int("index", event.index().into());
        }
        if event.status() != fb::ProfileExecutionStatus::UNKNOWN {
            entry.text("status", &event.status().variant_name().unwrap_or("UNKNOWN").to_lowercase());
        }
        let stats = event.stats();
        let values = [
            stats.started_at(),
            stats.finished_at(),
            stats.tuples_in(),
            stats.tuples_out(),
            stats.bytes_in(),
            stats.bytes_out(),
            stats.cpu_time_us(),
            stats.wall_time_us(),
            stats.blocked_time_us(),
            stats.memory_bytes(),
            stats.spilled_bytes(),
            stats.work_done(),
            stats.work_total(),
        ];
        for (bit, (name, value)) in STATS_FIELDS.iter().zip(values).enumerate() {
            if stats.reported() & (1 << bit) != 0 {
                // An `i64` does not hold every value
                entry.insert(name, Yaml::Real(value.to_string()));
            }
        }
        out.push(entry.into_yaml());
    }
    Yaml::Array(out)
}
