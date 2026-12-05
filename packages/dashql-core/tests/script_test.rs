//! Tests of `Script`: text edits and versions, parsing, analysis, statement text, dashboard and Vega-Lite rewrites,
//! formatting and statistics.

use dashql_buffers::status::StatusCode;
use dashql_core::analyzer::{AnalyzedScript, KpiSpec, VisRendererSpec};
use dashql_core::catalog::Catalog;
use dashql_core::catalog::CatalogLayer;
use dashql_core::script::Script;
use dashql_core::vis_rewrite::{VisBoard, VisFlow, VisRenderer};
use dashql_parser::span::TextSpan;

#[test]
fn text_version_changes_only_for_successful_text_edits() {
    let catalog = Catalog::new();
    let mut script = Script::new(&catalog);
    script.insert_text_at(100, "");
    script.erase_text_range(0, 100);
    script.replace_text("");
    assert_eq!(script.text_version(), 0);

    script.insert_text_at(100, "a\u{e9}z");
    assert_eq!(script.text_version(), 1);
    script.insert_text_at(1, "");
    script.erase_text_range(1, 0);
    script.erase_text_range(3, 100);
    script.erase_text_range(100, 100);
    script.replace_text("a\u{e9}z");
    assert_eq!(script.text_version(), 1);
    assert_eq!(script.to_text(), "a\u{e9}z");

    script.insert_text_at(100, "!");
    assert_eq!(script.text_version(), 2);
    assert_eq!(script.to_text(), "a\u{e9}z!");
    script.erase_text_range(1, 100);
    assert_eq!(script.text_version(), 3);
    assert_eq!(script.to_text(), "a");
    script.replace_text("select 1");
    assert_eq!(script.text_version(), 4);
}

#[test]
fn erases_to_the_end_when_the_count_overflows() {
    // The offsets come from JavaScript, the sum of offset and count must not overflow, e.g. on wasm32
    let catalog = Catalog::new();
    let mut script = Script::new(&catalog);
    script.replace_text("select 1");
    script.erase_text_range(1, usize::MAX);
    assert_eq!(script.to_text(), "s");
    script.erase_text_range(usize::MAX, usize::MAX);
    assert_eq!(script.to_text(), "s");
}

#[test]
fn parse_auto_scans() {
    let catalog = Catalog::new();
    let mut script = Script::new(&catalog);
    script.insert_text_at(0, "select 1");
    script.parse();
    assert!(script.parsed.is_some());
}

#[test]
fn analyze_special_function_arguments() {
    let scripts = [
        "select coalesce(a, b)",
        "select nullif(a, b)",
        "select current_time(2)",
        "select substring(a, 1, 2)",
        "select try_cast(a as bigint)",
    ];
    let catalog = Catalog::new();
    for input in scripts {
        let mut script = Script::new(&catalog);
        script.insert_text_at(0, input);
        assert!(script.analyze(&catalog, true).is_ok(), "{input}");
    }
}

#[test]
fn analyze_malformed_query_with_function_arguments() {
    let input = r#"
with events as (
    select *,
      ,
), aggregates_other as (
    select ts_hour, count(*) as metric, 'other' as target
    from events
    where not marker
    group by ts_hour, marker
), aggregates_filtered as (
    select ts_hour, count(*) as metric, 'filtered' as target
    from events
    where marker
    group by ts_hour
)
select * from aggregates_other
union all select * from aggregates_filtered
visualize using vegalite (
    mark => line,
    encoding => (
        x => (field => ts_hour, type => temporal),
        y => (field => metric, type => quantitative, aggregate => 'sum'),
        color => (field => target)
    )
);
"#;
    let catalog = Catalog::new();
    let mut script = Script::new(&catalog);
    script.insert_text_at(0, input);

    script.analyze(&catalog, true).unwrap();
    let parsed = script.parsed.as_ref().expect("parsed script");
    assert!(!parsed.errors.is_empty());
}

#[test]
fn analyzing_before_parsing() {
    let catalog = Catalog::new();
    let mut script = Script::new(&catalog);
    let error = script.analyze(&catalog, false).unwrap_err();
    assert_eq!(error.status, Some(StatusCode::SCRIPT_NOT_PARSED));
}

#[test]
fn tpch_q2() {
    let external_script_text = r#"
create table part (p_partkey integer not null, p_name varchar(55) not null, p_mfgr char(25) not null, p_brand char(10) not null, p_type varchar(25) not null, p_size integer not null, p_container char(10) not null, p_retailprice decimal(12,2) not null, p_comment varchar(23) not null, primary key (p_partkey));
create table supplier (s_suppkey integer not null, s_name char(25) not null, s_address varchar(40) not null, s_nationkey integer not null, s_phone char(15) not null, s_acctbal decimal(12,2) not null, s_comment varchar(101) not null, primary key (s_suppkey));
create table partsupp (ps_partkey integer not null, ps_suppkey integer not null, ps_availqty integer not null, ps_supplycost decimal(12,2) not null, ps_comment varchar(199) not null, primary key (ps_partkey,ps_suppkey));
create table customer (c_custkey integer not null, c_name varchar(25) not null, c_address varchar(40) not null, c_nationkey integer not null, c_phone char(15) not null, c_acctbal decimal(12,2) not null, c_mktsegment char(10) not null, c_comment varchar(117) not null, primary key (c_custkey));
create table orders (o_orderkey integer not null, o_custkey integer not null, o_orderstatus char(1) not null, o_totalprice decimal(12,2) not null, o_orderdate date not null, o_orderpriority char(15) not null, o_clerk char(15) not null, o_shippriority integer not null, o_comment varchar(79) not null, primary key (o_orderkey));
create table lineitem (l_orderkey integer not null, l_partkey integer not null, l_suppkey integer not null, l_linenumber integer not null, l_quantity decimal(12,2) not null, l_extendedprice decimal(12,2) not null, l_discount decimal(12,2) not null, l_tax decimal(12,2) not null, l_returnflag char(1) not null, l_linestatus char(1) not null, l_shipdate date not null, l_commitdate date not null, l_receiptdate date not null, l_shipinstruct char(25) not null, l_shipmode char(10) not null, l_comment varchar(44) not null, primary key (l_orderkey,l_linenumber));
create table nation (n_nationkey integer not null, n_name char(25) not null, n_regionkey integer not null, n_comment varchar(152) not null, primary key (n_nationkey));
create table region (r_regionkey integer not null, r_name char(25) not null, r_comment varchar(152) not null, primary key (r_regionkey));
    "#;

    let main_script_text = r#"
select
    s_acctbal,
    s_name,
    n_name,
    p_partkey,
    p_mfgr,
    s_address,
    s_phone,
    s_comment
from
    part,
    supplier,
    partsupp,
    nation,
    region
where
    p_partkey = ps_partkey
    and s_suppkey = ps_suppkey
    and p_size = 15
    and p_type like '%BRASS'
    and s_nationkey = n_nationkey
    and n_regionkey = r_regionkey
    and r_name = 'EUROPE'
    and ps_supplycost = (
        select
            min(ps_supplycost)
        from
            partsupp,
            supplier,
            nation,
            region
        where
            p_partkey = ps_partkey
            and s_suppkey = ps_suppkey
            and s_nationkey = n_nationkey
            and n_regionkey = r_regionkey
            and r_name = 'EUROPE'
    )
order by
    s_acctbal desc,
    n_name,
    s_name,
    p_partkey
limit 100
    "#;

    let mut catalog = Catalog::new();
    let mut external_script = Script::new(&catalog);
    external_script.insert_text_at(0, external_script_text);
    external_script.scan();
    external_script.parse();
    external_script.analyze(&catalog, true).unwrap();

    let mut main_script = Script::new(&catalog);
    main_script.insert_text_at(0, main_script_text);
    main_script.scan();
    main_script.parse();

    catalog.load_script(external_script.analyzed.clone().unwrap(), CatalogLayer::SESSION).unwrap();
    main_script.analyze(&catalog, true).unwrap();
}

#[test]
fn replace_text() {
    let catalog = Catalog::new();
    let mut script = Script::new(&catalog);
    script.insert_text_at(0, "foo");
    assert_eq!(script.to_text(), "foo");
    script.replace_text("bar");
    assert_eq!(script.to_text(), "bar");
}

#[test]
fn converts_text_span_to_string() {
    let catalog = Catalog::new();
    let mut script = Script::new(&catalog);

    script.replace_text("select 'Grüße'");
    assert_eq!(script.to_text_span(TextSpan { offset: 7, length: 9 }), "'Grüße'");
    assert_eq!(script.to_text_span(TextSpan { offset: 100, length: 1 }), "");
    assert_eq!(script.to_text_span(TextSpan { offset: 7, length: u32::MAX }), "'Grüße'");
}

fn parsed_script(text: &str) -> Script {
    let catalog = Catalog::new();
    let mut script = Script::new(&catalog);
    script.replace_text(text);
    script.parse();
    script
}

#[test]
fn statement_text_is_the_first_statement_without_separator() {
    assert_eq!(parsed_script("  select 1 ; select 2").statement_text(false).unwrap(), "select 1");
    assert_eq!(parsed_script("").statement_text(false).unwrap(), "");
    assert_eq!(parsed_script("-- only a comment").statement_text(false).unwrap(), "");

    let catalog = Catalog::new();
    let mut script = Script::new(&catalog);
    script.replace_text("select 1");
    assert_eq!(script.statement_text(false).unwrap_err().status, Some(StatusCode::SCRIPT_NOT_PARSED));
    assert_eq!(script.statement_text(true).unwrap(), "select 1");
}

fn board(row: Option<i32>, column: Option<i32>, width: i32, height: i32) -> VisBoard {
    VisBoard { row, column, width, height }
}

fn vegalite(json: &str) -> VisRenderer {
    VisRenderer::from_parts("vegalite", json).unwrap()
}

/// The Vega-Lite spec and the highlight of the first visualization of a script
fn vegalite_of(analyzed: &AnalyzedScript) -> (&serde_json::Map<String, serde_json::Value>, Option<&str>) {
    match &analyzed.visualization_specs[0].renderer {
        VisRendererSpec::VegaLite { spec, highlight } => (spec, highlight.as_deref()),
        renderer => panic!("no vegalite: {renderer:?}"),
    }
}

/// The KPI card of the first visualization of a script
fn kpi_of(analyzed: &AnalyzedScript) -> &KpiSpec {
    match &analyzed.visualization_specs[0].renderer {
        VisRendererSpec::Kpi(kpi) => kpi,
        renderer => panic!("no kpi: {renderer:?}"),
    }
}

#[test]
fn rewrite_vis_board_replaces_or_inserts_the_placement() {
    // A new board placement goes after the renderer, the comment becomes Javadoc-style
    let mut script = parsed_script("/* @vis table */\nselect 1");
    assert_eq!(
        script.rewrite_vis_board(0, Some(&board(Some(2), Some(3), 4, 5)), false).unwrap(),
        "/**\n * @vis table\n * @board row=2 column=3 width=4 height=5\n */\nselect 1"
    );
    // The placement is replaced, the content of the other tags stays as written
    let mut script = parsed_script("/* @vis vegalite {\"mark\":   \"bar\"}\n   @board row=9 width=1 */\nselect 1");
    assert_eq!(
        script.rewrite_vis_board(0, Some(&board(None, None, 6, 3)), false).unwrap(),
        "/**\n * @vis vegalite {\"mark\":   \"bar\"}\n * @board width=6 height=3\n */\nselect 1"
    );
    // A `card` tag, the alias of `board`, is replaced in place by `board`
    let mut script = parsed_script("/* @vis table\n   @board row=1 width=4 */\nselect 1");
    assert_eq!(
        script.rewrite_vis_board(0, Some(&board(Some(2), None, 4, 2)), false).unwrap(),
        "/**\n * @vis table\n * @board row=2 width=4 height=2\n */\nselect 1"
    );
    // Line comments and other layouts become the canonical comment
    for before in ["-- @vis table\n-- @end\n", "-- @vis table\n", "/*\n   @vis table\n*/\n"] {
        let mut script = parsed_script(&format!("{before}select 1"));
        assert_eq!(
            script.rewrite_vis_board(0, Some(&board(Some(0), None, 12, 1)), false).unwrap(),
            "/**\n * @vis table\n * @board row=0 width=12 height=1\n */\nselect 1"
        );
    }
    let mut script = parsed_script("/**\n * Sales.\n * @vis table\n */\nselect 1");
    assert_eq!(
        script.rewrite_vis_board(0, Some(&board(None, None, 6, 3)), false).unwrap(),
        "/**\n * Sales.\n *\n * @vis table\n * @board width=6 height=3\n */\nselect 1"
    );
}

#[test]
fn rewrite_vis_flow_places_the_script() {
    let flow = VisFlow { position: Some((-16, 240)), ..Default::default() };
    // A new position goes on the terminal statement, after its `@vis` tags
    let mut script = parsed_script("create table t (a int);\n/* Rows.\n   @vis table */\nselect a from t");
    assert_eq!(
        script.rewrite_vis_flow(Some(&flow), false).unwrap(),
        "create table t (a int);\n/**\n * Rows.\n *\n * @vis table\n * @flow x=-16 y=240\n */\nselect a from t"
    );
    // A statement that is no query gets a new comment
    let mut script = parsed_script("create table t (a int)");
    assert_eq!(
        script.rewrite_vis_flow(Some(&flow), false).unwrap(),
        "/** @flow x=-16 y=240 */\ncreate table t (a int)"
    );
    // An existing position is replaced where it is, the first one in statement order
    let mut script = parsed_script("/* @flow x=1 y=2 */\ncreate table t (a int);\nselect a from t");
    assert_eq!(
        script.rewrite_vis_flow(Some(&flow), false).unwrap(),
        "/** @flow x=-16 y=240 */\ncreate table t (a int);\nselect a from t"
    );
    // Removing the position removes the comment it was alone in
    let mut script = parsed_script("/* @flow x=1 y=2 */\ncreate table t (a int);\n/* @vis table */\nselect a from t");
    assert_eq!(
        script.rewrite_vis_flow(None, false).unwrap(),
        "create table t (a int);\n/* @vis table */\nselect a from t"
    );
    // A script has one position: setting it keeps the first tag, removing it removes every tag
    let two = "/* @flow x=1 y=1 */\nselect 1;\n/* @vis table\n   @flow x=5 y=5 */\nselect 2";
    assert_eq!(
        parsed_script(two).rewrite_vis_flow(Some(&flow), false).unwrap(),
        "/** @flow x=-16 y=240 */\nselect 1;\n/** @vis table */\nselect 2"
    );
    assert_eq!(parsed_script(two).rewrite_vis_flow(None, false).unwrap(), "select 1;\n/** @vis table */\nselect 2");
    // Without a position, removing it leaves the text alone
    let mut script = parsed_script("select 1");
    assert_eq!(script.rewrite_vis_flow(None, false).unwrap(), "select 1");
    // A script without statements has nothing to place
    assert!(parsed_script("").rewrite_vis_flow(Some(&flow), false).is_err());
    // A resized box has a width and a chart height, with or without a position
    let sized = VisFlow { width: Some(400), height: Some(96), ..flow };
    assert_eq!(
        parsed_script("select 1").rewrite_vis_flow(Some(&sized), false).unwrap(),
        "/** @flow x=-16 y=240 width=400 height=96 */\nselect 1"
    );
    let unplaced = VisFlow { position: None, ..sized };
    assert_eq!(
        parsed_script("/* @flow x=1 y=2 */\nselect 1").rewrite_vis_flow(Some(&unplaced), false).unwrap(),
        "/** @flow width=400 height=96 */\nselect 1"
    );
}

#[test]
fn rewrite_vis_tags_consolidate_the_annotation() {
    // The tagged comments of a query become one comment in place of the first one
    let text = "-- @param\n-- Add to timestamps.\n-- No `date_sub`.\n-- @end\n\n/* @vis vegalite\n   {\"mark\": \"bar\"}\n*/\nselect 1 as a";
    let mut script = parsed_script(text);
    assert_eq!(
        script.rewrite_vis_board(0, Some(&board(None, None, 6, 3)), false).unwrap(),
        "/**\n * @param\n * Add to timestamps.\n * No `date_sub`.\n * @vis vegalite\n * {\"mark\": \"bar\"}\n * @board width=6 height=3\n */\nselect 1 as a"
    );
    // A new renderer goes after the parameters
    let mut script = parsed_script("/* @param Sales. */\n-- @param :a = 1\nselect 1 as a");
    assert_eq!(
        script.rewrite_vis_renderer(0, Some(&VisRenderer::Table), false).unwrap(),
        "/**\n * @param Sales.\n * @param :a = 1\n * @vis table\n */\nselect 1 as a"
    );
    // Ordinary comments and the text before the first tag of a block comment are the description, it goes on top
    let mut script =
        parsed_script("-- Note\n/* Revenue.\n   @vis table */\n-- More\n\n/* @param Sales. */\nselect 1 as a");
    assert_eq!(
        script.rewrite_vis_board(0, Some(&board(None, None, 6, 3)), false).unwrap(),
        "/**\n * Note\n * Revenue.\n * More\n *\n * @vis table\n * @board width=6 height=3\n * @param Sales.\n */\nselect 1 as a"
    );
    // The text before the first tag of a later block comment goes in front of all tags
    let mut script = parsed_script("/* @param Sales. */\n/* Note.\n   @vis table */\nselect 1 as a");
    assert_eq!(
        script.rewrite_vis_board(0, Some(&board(None, None, 6, 3)), false).unwrap(),
        "/**\n * Note.\n *\n * @param Sales.\n * @vis table\n * @board width=6 height=3\n */\nselect 1 as a"
    );
    // The comment keeps its indentation
    let mut script = parsed_script("  /* @vis table */\n  /* @board width=4 */\n  select 1 as a");
    assert_eq!(
        script.rewrite_vis_renderer(0, Some(&VisRenderer::Table), false).unwrap(),
        "  /**\n   * @vis table\n   * @board width=4\n   */\n  select 1 as a"
    );
}

#[test]
fn rewrite_vis_board_places_a_statement_without_a_renderer() {
    // A query without a renderer is a collapsed card, the placement goes where a renderer would go
    let mut script = parsed_script("select 1");
    assert_eq!(
        script.rewrite_vis_board(0, Some(&board(Some(1), Some(0), 4, 3)), false).unwrap(),
        "/** @board row=1 column=0 width=4 height=3 */\nselect 1"
    );
    let mut script = parsed_script("-- @param :a = 1\n-- @flow x=1 y=2\nselect :a");
    assert_eq!(
        script.rewrite_vis_board(0, Some(&board(None, None, 6, 3)), false).unwrap(),
        "/**\n * @param :a = 1\n * @board width=6 height=3\n * @flow x=1 y=2\n */\nselect :a"
    );
    // Any statement is placed
    let mut script = parsed_script("create table t (a int)");
    assert_eq!(
        script.rewrite_vis_board(0, Some(&board(None, None, 6, 3)), false).unwrap(),
        "/** @board width=6 height=3 */\ncreate table t (a int)"
    );
    // A new renderer goes in front of a placement
    let mut script = parsed_script("/** @vis table */\nselect 1");
    assert_eq!(
        script.rewrite_vis_board(0, Some(&board(None, None, 4, 3)), false).unwrap(),
        "/**\n * @vis table\n * @board width=4 height=3\n */\nselect 1"
    );
}

#[test]
fn rewrite_vis_board_targets_a_statement() {
    let text = "/* @vis table */\nselect 1;\ndelete from t;\n/* @vis table */\nselect 2";
    let mut script = parsed_script(text);
    assert_eq!(
        script.rewrite_vis_board(0, Some(&board(None, None, 6, 3)), false).unwrap(),
        "/**\n * @vis table\n * @board width=6 height=3\n */\nselect 1;\ndelete from t;\n/* @vis table */\nselect 2"
    );
    assert_eq!(
        script.rewrite_vis_board(2, Some(&board(None, None, 6, 3)), false).unwrap(),
        "/* @vis table */\nselect 1;\ndelete from t;\n/**\n * @vis table\n * @board width=6 height=3\n */\nselect 2"
    );
}

#[test]
fn rewrite_vis_board_clamps_the_grid() {
    let mut script = parsed_script("/* @vis table */ select 1");
    // Negative rows are dropped, the width is limited to the 12 columns, the column to the free space
    for (input, expected) in [
        (board(Some(-1), Some(20), 40, -3), "column=0 width=12 height=1"),
        (board(None, Some(20), 4, 1), "column=8 width=4 height=1"),
        (board(None, Some(-5), 0, 2), "column=0 width=1 height=2"),
    ] {
        assert_eq!(
            script.rewrite_vis_board(0, Some(&input), false).unwrap(),
            format!("/**\n * @vis table\n * @board {expected}\n */ select 1")
        );
    }
}

#[test]
fn rewrite_vis_renderer_replaces_inserts_and_removes() {
    // The renderer keeps its place
    let mut script = parsed_script("/* @vis table\n   @board width=4 */\nselect 1 as a");
    assert_eq!(
        script.rewrite_vis_renderer(0, Some(&vegalite("{\"mark\": \"bar\"}")), false).unwrap(),
        "/**\n * @vis vegalite\n * {\"mark\": \"bar\"}\n * @board width=4\n */\nselect 1 as a"
    );
    let mut script = parsed_script("/* @vis table */\nselect 1 as a");
    assert_eq!(
        script.rewrite_vis_renderer(0, Some(&vegalite("{\"mark\": \"bar\"}")), false).unwrap(),
        "/**\n * @vis vegalite\n * {\"mark\": \"bar\"}\n */\nselect 1 as a"
    );
    // Markdown templates keep their lines, also lines that start with `*`
    let mut script = parsed_script("-- @vis table\nselect 1 as a");
    let markdown = VisRenderer::from_parts("markdown", "### {{a}}\n\n* item").unwrap();
    let text = script.rewrite_vis_renderer(0, Some(&markdown), false).unwrap();
    assert_eq!(text, "/**\n * @vis markdown\n * ### {{a}}\n *\n * * item\n */\nselect 1 as a");
    let catalog = Catalog::new();
    let mut written = Script::new(&catalog);
    written.replace_text(&text);
    written.analyze(&catalog, true).unwrap();
    assert!(matches!(
        &written.analyzed.as_ref().unwrap().visualization_specs[0].renderer,
        VisRendererSpec::Markdown(template) if template == "### {{a}}\n\n* item"
    ));
    // A query without tags gets a comment with its description, a renderer goes before a board placement
    let mut script = parsed_script("-- Sales\nselect 1 as a");
    assert_eq!(
        script.rewrite_vis_renderer(0, Some(&VisRenderer::Table), false).unwrap(),
        "/**\n * Sales\n *\n * @vis table\n */\nselect 1 as a"
    );
    let mut script = parsed_script("select 0;\n  select 1 as a");
    assert_eq!(
        script.rewrite_vis_renderer(1, Some(&VisRenderer::Table), false).unwrap(),
        "select 0;\n  /** @vis table */\n  select 1 as a"
    );
    let mut script = parsed_script("select 0; select 1 as a");
    assert_eq!(
        script.rewrite_vis_renderer(1, Some(&VisRenderer::Table), false).unwrap(),
        "select 0;\n/** @vis table */\nselect 1 as a"
    );
    // Removing the only tag removes the comment
    let mut script = parsed_script("/* @vis table */\nselect 1 as a");
    assert_eq!(script.rewrite_vis_renderer(0, None, false).unwrap(), "select 1 as a");
}

#[test]
fn rewrite_vis_renderer_drops_the_placement_of_another_section() {
    // A collapsed card that gets a renderer moves to the visualizations, its placement among the scripts is dropped
    let mut script = parsed_script("/** @board row=2 column=4 width=4 height=1 */\nselect 1 as a");
    assert_eq!(
        script.rewrite_vis_renderer(0, Some(&VisRenderer::Table), false).unwrap(),
        "/** @vis table */\nselect 1 as a"
    );
    let mut script = parsed_script("/**\n * @param :a = 1\n * @vis board width=4\n * @flow x=1 y=2\n */\nselect :a");
    assert_eq!(
        script.rewrite_vis_renderer(0, Some(&VisRenderer::Table), false).unwrap(),
        "/**\n * @param :a = 1\n * @vis table\n * @flow x=1 y=2\n */\nselect :a"
    );
    let mut script = parsed_script("/** @board row=2 width=4 */\nselect 1 as a");
    assert_eq!(
        script.rewrite_vegalite("{\"mark\": \"bar\"}", false).unwrap().0,
        "/**\n * @vis vegalite\n * {\"mark\": \"bar\"}\n */\nselect 1 as a"
    );
    // A visualization that loses its renderer collapses into the scripts, its placement is dropped
    let mut script = parsed_script("/* @vis table\n   @board row=12 column=6 width=6 height=4 */\nselect 1");
    assert_eq!(script.rewrite_vis_renderer(0, None, false).unwrap(), "select 1");
    // Replacing a renderer keeps the card in its section and its placement
    let mut script = parsed_script("/* @vis table\n   @board row=12 column=6 width=6 height=4 */\nselect 1");
    assert_eq!(
        script.rewrite_vis_renderer(0, Some(&vegalite("{\"mark\": \"bar\"}")), false).unwrap(),
        "/**\n * @vis vegalite\n * {\"mark\": \"bar\"}\n * @board row=12 column=6 width=6 height=4\n */\nselect 1"
    );
}

#[test]
fn rewrite_vis_tags_removes_tags() {
    let mut script = parsed_script("/* @vis table\n   @board width=4 */\nselect 1");
    assert_eq!(script.rewrite_vis_board(0, None, false).unwrap(), "/** @vis table */\nselect 1");
    let mut script = parsed_script("/* Sales\n   @vis table\n   @param :a = 1\n*/\nselect :a");
    assert_eq!(
        script.rewrite_vis_renderer(0, None, false).unwrap(),
        "/**\n * Sales\n *\n * @param :a = 1\n */\nselect :a"
    );
    // The text before the first tag stays an ordinary comment
    let mut script = parsed_script("/* Sales\n   @vis table\n*/\nselect 1");
    assert_eq!(script.rewrite_vis_renderer(0, None, false).unwrap(), "/** Sales */\nselect 1");
    let mut script = parsed_script("-- @param Sales\n-- @vis table\nselect 1");
    assert_eq!(script.rewrite_vis_renderer(0, None, false).unwrap(), "/** @param Sales */\nselect 1");
    // The comments of the annotation and the blank lines between them are replaced
    let mut script = parsed_script("-- @param Sales\n-- @end\n\n/* @vis table */\nselect 1");
    assert_eq!(script.rewrite_vis_renderer(0, None, false).unwrap(), "/** @param Sales */\nselect 1");
    let mut script = parsed_script("-- @param Sales\n/* @vis table */ select 1");
    assert_eq!(script.rewrite_vis_renderer(0, None, false).unwrap(), "/** @param Sales */ select 1");
    for text in ["-- @vis table\n-- @end\nselect 1", "-- @vis table\nselect 1"] {
        assert_eq!(parsed_script(text).rewrite_vis_renderer(0, None, false).unwrap(), "select 1");
    }
    // Nothing to remove
    let mut script = parsed_script("select 1");
    assert_eq!(script.rewrite_vis_board(0, None, false).unwrap(), "select 1");
}

#[test]
fn rewrite_vis_tags_escape_comment_delimiters() {
    let mut script = parsed_script("/* @vis table */\nselect 1 as a");
    assert_eq!(
        script.rewrite_vis_renderer(0, Some(&vegalite("{\"title\": \"/* a */\"}")), false).unwrap(),
        "/**\n * @vis vegalite\n * {\"title\": \"/\\u002a a *\\/\"}\n */\nselect 1 as a"
    );
    // The escaped spec reads back unchanged
    let catalog = Catalog::new();
    let mut escaped = Script::new(&catalog);
    escaped.replace_text(&script.rewrite_vis_renderer(0, Some(&vegalite("{\"title\": \"/* a */\"}")), false).unwrap());
    escaped.analyze(&catalog, true).unwrap();
    let analyzed = escaped.analyzed.as_ref().unwrap();
    assert!(analyzed.parsed.scanned.errors.is_empty() && analyzed.errors.is_empty());
    assert_eq!(vegalite_of(analyzed).0["title"], "/* a */");
    // A Markdown template or a parameter cannot be escaped
    let markdown = VisRenderer::from_parts("markdown", "a */ b").unwrap();
    let error = script.rewrite_vis_renderer(0, Some(&markdown), false).unwrap_err();
    assert_eq!(error.message, "a comment tag cannot contain /* or */");
    let mut script = parsed_script("-- @param see */ here\n/* @vis table */\nselect 1 as a");
    assert!(script.rewrite_vis_board(0, Some(&board(None, None, 6, 3)), false).is_err());
}

#[test]
fn rewrite_vis_renderer_writes_a_kpi_card() {
    // The args stay on the line of the tag, separated by single spaces
    let mut script = parsed_script("/* @vis table\n   @board width=4 */\nselect 1 as day, 2 as revenue");
    let kpi = VisRenderer::from_parts("kpi", " value=revenue   x=day ").unwrap();
    let text = script.rewrite_vis_renderer(0, Some(&kpi), false).unwrap();
    assert_eq!(text, "/**\n * @vis kpi value=revenue x=day\n * @board width=4\n */\nselect 1 as day, 2 as revenue");
    let catalog = Catalog::new();
    let mut written = Script::new(&catalog);
    written.replace_text(&text);
    written.analyze(&catalog, true).unwrap();
    let analyzed = written.analyzed.as_ref().unwrap();
    assert!(analyzed.errors.is_empty(), "{:?}", analyzed.errors);
    assert_eq!(kpi_of(analyzed).value.as_deref(), Some("revenue"));
    let spec = &analyzed.visualization_specs[0];
    // The placement sizes the card, a size it leaves out is the one of a KPI card
    assert_eq!((spec.dashboard.width, spec.dashboard.height), (4, 3));
    // Without args the tag is one word
    let mut script = parsed_script("select 1 as a");
    let kpi = VisRenderer::from_parts("kpi", "").unwrap();
    assert_eq!(script.rewrite_vis_renderer(0, Some(&kpi), false).unwrap(), "/** @vis kpi */\nselect 1 as a");
}

#[test]
fn rewrite_vis_renderer_keeps_the_args_of_a_chart() {
    // The args of a chart stay on the line of the tag
    let mut script = parsed_script("select 'a' as k, true as b");
    let chart = vegalite(" highlight = b {\"mark\": \"bar\"}");
    let text = script.rewrite_vis_renderer(0, Some(&chart), false).unwrap();
    assert_eq!(text, "/**\n * @vis vegalite highlight=b\n * {\"mark\": \"bar\"}\n */\nselect 'a' as k, true as b");
    // A new spec without args keeps the args of the chart it replaces, e.g. from the chart builder
    let mut script = parsed_script(&text);
    let (text, _) = script.rewrite_vegalite("{\"mark\": \"point\"}", false).unwrap();
    assert_eq!(text, "/**\n * @vis vegalite highlight=b\n * {\"mark\": \"point\"}\n */\nselect 'a' as k, true as b");
    let catalog = Catalog::new();
    let mut written = Script::new(&catalog);
    written.replace_text(&text);
    written.analyze(&catalog, true).unwrap();
    let analyzed = written.analyzed.as_ref().unwrap();
    assert!(analyzed.errors.is_empty(), "{:?}", analyzed.errors);
    assert_eq!(vegalite_of(analyzed).1, Some("b"));
    // A spec with args of its own replaces them, args with problems are an error
    let mut script = parsed_script(&text);
    let text = script.rewrite_vis_renderer(0, Some(&vegalite("highlight=k {}")), false).unwrap();
    assert_eq!(text, "/**\n * @vis vegalite highlight=k\n * {}\n */\nselect 'a' as k, true as b");
    assert!(VisRenderer::from_parts("vegalite", "highlight {}").is_err());
}

#[test]
fn kpi_tag_warnings_point_at_the_args() {
    let text = "/* @vis kpi value=total x=day delta=last width=3 */\nselect 1 as day, 2 as revenue";
    let catalog = Catalog::new();
    let mut script = Script::new(&catalog);
    script.replace_text(text);
    script.analyze(&catalog, true).unwrap();
    let analyzed = script.analyzed.as_ref().unwrap();
    let warnings: Vec<(usize, &str)> =
        analyzed.errors.iter().map(|e| (e.text_span.unwrap().offset as usize, e.message.as_str())).collect();
    assert_eq!(
        warnings,
        vec![
            (
                text.find("width=3").unwrap(),
                "unknown @vis kpi arg \"width\", expected value, x, delta, chart, base, better or format"
            ),
            (text.find("value=total").unwrap(), "unknown column \"total\", the statement has the columns day, revenue"),
            (text.find("delta=last").unwrap(), "unknown @vis kpi delta \"last\", expected previous, first, none"),
        ]
    );
    // An unknown column or delta is a warning, the card still shows
    let kpi = kpi_of(analyzed);
    assert_eq!((kpi.value.as_deref(), kpi.x.as_deref()), (Some("total"), Some("day")));
}

#[test]
fn vis_tag_warnings_point_at_the_json() {
    // The warnings point at the top-level `data` key and at the `field` value, not at the same text elsewhere
    let text = "-- @vis vegalite {\"description\": \"data\", \"title\": \"b\",\n--   \"data\": {\"name\": \"t\"},\n--   \"encoding\": {\"x\": {\"field\": \"b\"}}}\n-- @end\nselect 1 as a";
    let catalog = Catalog::new();
    let mut script = Script::new(&catalog);
    script.replace_text(text);
    script.analyze(&catalog, true).unwrap();
    let warnings: Vec<usize> =
        script.analyzed.as_ref().unwrap().errors.iter().map(|e| e.text_span.unwrap().offset as usize).collect();
    assert_eq!(warnings, vec![text.find("\"data\": {").unwrap(), text.rfind("\"b\"").unwrap()]);
}

#[test]
fn rewrite_vis_tags_check_the_statement() {
    let not_parsed = Some(StatusCode::SCRIPT_NOT_PARSED);
    let table = Some(&VisRenderer::Table);
    assert_eq!(
        parsed_script("/* @vis table */ select 1 +").rewrite_vis_renderer(0, table, false).unwrap_err().status,
        not_parsed
    );
    assert!(parsed_script("create table t (a int)").rewrite_vis_renderer(0, table, false).is_err());
    assert!(parsed_script("select 1").rewrite_vis_renderer(1, table, false).is_err());
    assert!(parsed_script("select 1").rewrite_vis_board(1, Some(&board(None, None, 6, 3)), false).is_err());
    assert!(VisRenderer::from_parts("vegalite", "[1]").is_err());
    assert!(VisRenderer::from_parts("markdown", " ").is_err());
    assert!(VisRenderer::from_parts("chart", "").is_err());
    assert!(VisRenderer::from_parts("kpi", "").is_ok());
    // The args of a KPI card are read like SQL, a quoted name keeps its spaces
    assert_eq!(
        VisRenderer::from_parts("kpi", r#" value = "Total  Revenue"   x=day "#).unwrap(),
        VisRenderer::Kpi(r#"value="Total  Revenue" x=day"#.to_string())
    );
    assert!(VisRenderer::from_parts("kpi", "width:3").is_err());
    // An unparsed script is parsed if requested
    let catalog = Catalog::new();
    let mut script = Script::new(&catalog);
    script.replace_text("/* @vis table */ select 1");
    assert_eq!(script.rewrite_vis_renderer(0, None, false).unwrap_err().status, not_parsed);
    assert_eq!(script.rewrite_vis_renderer(0, None, true).unwrap(), "select 1");
}

#[test]
fn rewrite_vis_tags_apply_spans_to_the_current_text() {
    // The spans of the outdated parse are spliced into the new text
    let mut script = parsed_script("/* @vis table */ select 1");
    script.replace_text("/* @vis table */ select 2");
    assert_eq!(
        script.rewrite_vis_board(0, Some(&board(None, None, 6, 3)), false).unwrap(),
        "/**\n * @vis table\n * @board width=6 height=3\n */ select 2"
    );
    script.replace_text("x");
    assert!(script.rewrite_vis_board(0, Some(&board(None, None, 6, 3)), false).is_err());
}

#[test]
fn rewrite_vegalite_inserts_a_comment() {
    let mut script = parsed_script("select 1 as a");
    assert_eq!(
        script.rewrite_vegalite(r#"{"mark":"bar","encoding":{"x":{"field":"a"}}}"#, false).unwrap().0,
        "/**\n * @vis vegalite\n * {\"mark\": \"bar\", \"encoding\": {\"x\": {\"field\": \"a\"}}}\n */\nselect 1 as a"
    );
    // The parameter joins the comment
    let mut script = parsed_script("/* @param Revenue. */\nselect 1 as a");
    assert_eq!(
        script.rewrite_vegalite(r#"{"mark":"bar"}"#, false).unwrap().0,
        "/**\n * @param Revenue.\n * @vis vegalite\n * {\"mark\": \"bar\"}\n */\nselect 1 as a"
    );
}

#[test]
fn rewrite_vegalite_puts_the_description_on_top() {
    let vis = "@vis vegalite\n * {\"mark\": \"bar\"}";
    let cases = [
        // The description joins the comment of the tags, an empty line separates them
        (
            "/* Monthly revenue. */\nselect 1".to_string(),
            format!("/**\n * Monthly revenue.\n *\n * {vis}\n */\nselect 1"),
        ),
        (
            "-- Monthly revenue\n-- by region\nselect 1".to_string(),
            format!("/**\n * Monthly revenue\n * by region\n *\n * {vis}\n */\nselect 1"),
        ),
        // A description below the tags moves on top of them
        (
            "/** @param :min = 10 */\n/* Monthly revenue. */\nselect 1".to_string(),
            format!("/**\n * Monthly revenue.\n *\n * @param :min = 10\n * {vis}\n */\nselect 1"),
        ),
        (
            "/* @flow x=1 y=2 */\n-- Monthly revenue\nselect 1".to_string(),
            format!("/**\n * Monthly revenue\n *\n * {vis}\n * @flow x=1 y=2\n */\nselect 1"),
        ),
        // Text after a tag that ends at its line is description, e.g. after the value of a parameter
        (
            "/* @param :min = 10\n   Monthly revenue. */\nselect 1".to_string(),
            format!("/**\n * Monthly revenue.\n *\n * @param :min = 10\n * {vis}\n */\nselect 1"),
        ),
        (
            "-- @param :min = 10\n-- Monthly revenue\nselect 1".to_string(),
            format!("/**\n * Monthly revenue\n *\n * @param :min = 10\n * {vis}\n */\nselect 1"),
        ),
        // The descriptions keep their order, the blank lines between them go
        (
            "-- Monthly revenue\n\n/* @vis table */\n/* by region */\nselect 1".to_string(),
            format!("/**\n * Monthly revenue\n * by region\n *\n * {vis}\n */\nselect 1"),
        ),
    ];
    for (before, after) in cases {
        assert_eq!(parsed_script(&before).rewrite_vegalite(r#"{"mark": "bar"}"#, false).unwrap().0, after, "{before}");
    }
    // The comments of the previous statement stay
    assert_eq!(
        parsed_script("select 1; -- one\n-- Two.\nselect 2").rewrite_vegalite(r#"{"mark": "bar"}"#, false).unwrap().0,
        format!("select 1; -- one\n/**\n * Two.\n *\n * {vis}\n */\nselect 2")
    );
}

#[test]
fn param_values_end_at_their_line() {
    // The text after the value is a description, not a part of the literal
    for text in [
        "/* @param :min = 10\n   Minimum revenue. */\nselect :min",
        "-- @param :min = 10\n-- Minimum revenue\nselect :min",
    ] {
        let catalog = Catalog::new();
        let mut script = Script::new(&catalog);
        script.replace_text(text);
        script.analyze(&catalog, true).unwrap();
        let analyzed = script.analyzed.as_ref().unwrap();
        assert_eq!(analyzed.param_values.len(), 1, "{text}");
        assert!(analyzed.param_values[0].literal.is_some(), "{text}");
        assert!(analyzed.errors.is_empty(), "{text}");
    }
}

#[test]
fn rewrite_vegalite_replaces_the_renderer() {
    // The JSON goes on the line after the tag, the board placement stays
    let mut script = parsed_script("/* @vis vegalite {\"mark\": \"line\"}\n   @board width=6 */\nselect 1");
    assert_eq!(
        script.rewrite_vegalite(r#"{"mark": "bar"}"#, false).unwrap().0,
        "/**\n * @vis vegalite\n * {\"mark\": \"bar\"}\n * @board width=6\n */\nselect 1"
    );
    // A multi-line spec and other renderers are replaced
    let mut script =
        parsed_script("/* @board width=6\n   @vis vegalite\n   {\n     \"mark\": \"line\"\n   }\n*/\nselect 1");
    assert_eq!(
        script.rewrite_vegalite(r#"{"mark": "bar"}"#, false).unwrap().0,
        "/**\n * @board width=6\n * @vis vegalite\n * {\"mark\": \"bar\"}\n */\nselect 1"
    );
    let mut script = parsed_script("/* @vis table */ select 1");
    assert_eq!(
        script.rewrite_vegalite(r#"{"mark": "bar"}"#, false).unwrap().0,
        "/**\n * @vis vegalite\n * {\"mark\": \"bar\"}\n */ select 1"
    );
    // Line comments and gutters become the canonical comment
    for before in [
        "-- @vis markdown\n-- **{{a}}**\n-- @board width=2\n-- @end\n",
        "/*\n * @vis table\n * @board width=2\n */\n",
        "/** @vis table\n  * @board width=2 */\n",
    ] {
        let mut script = parsed_script(&format!("{before}select 1"));
        assert_eq!(
            script.rewrite_vegalite(r#"{"mark": "bar"}"#, false).unwrap().0,
            "/**\n * @vis vegalite\n * {\"mark\": \"bar\"}\n * @board width=2\n */\nselect 1"
        );
    }
}

#[test]
fn rewrite_vegalite_returns_the_span_of_the_tag() {
    let (text, span) = parsed_script("/* @param Sales.\n   @vis table\n   @board width=6 */\nselect 1")
        .rewrite_vegalite("{}", false)
        .unwrap();
    assert_eq!(&text[span.offset as usize..span.end() as usize], "@vis vegalite\n * {}");
    let (text, span) = parsed_script("select 1").rewrite_vegalite("{}", false).unwrap();
    assert_eq!(&text[span.offset as usize..span.end() as usize], "@vis vegalite\n * {}");
}

#[test]
fn rewrite_vegalite_escapes_comment_delimiters() {
    let mut script = parsed_script("select 1");
    let (text, _) = script.rewrite_vegalite(r#"{"title": "a */ b /* c"}"#, false).unwrap();
    assert_eq!(text, "/**\n * @vis vegalite\n * {\"title\": \"a *\\/ b /\\u002a c\"}\n */\nselect 1");
    // The comment neither nests nor ends early, the spec reads back unchanged
    let catalog = Catalog::new();
    let mut written = Script::new(&catalog);
    written.replace_text(&text);
    written.analyze(&catalog, true).unwrap();
    let analyzed = written.analyzed.as_ref().unwrap();
    assert!(
        analyzed.parsed.scanned.errors.is_empty() && analyzed.parsed.errors.is_empty() && analyzed.errors.is_empty()
    );
    assert_eq!(vegalite_of(analyzed).0["title"], "a */ b /* c");
}

#[test]
fn rewrite_vegalite_spans_lines_in_every_comment() {
    // A spec of several lines reads back unchanged behind the indentation, `-- ` and the ` * ` gutter
    let spec = r#"{"mark": "bar", "encoding": {"x": {"field": "a", "type": "nominal", "axis": {"title": "The first column of the query"}}}}"#;
    for before in [
        "/* @vis table */\n",
        "-- @vis table\n-- @end\n",
        "/*\n * @vis table\n */\n",
        "/** @vis table\n  * @board width=2 */\n",
    ] {
        let (text, _) = parsed_script(&format!("{before}select 1 as a")).rewrite_vegalite(spec, false).unwrap();
        assert!(text.lines().count() > 3, "{text}");
        let catalog = Catalog::new();
        let mut written = Script::new(&catalog);
        written.replace_text(&text);
        written.analyze(&catalog, true).unwrap();
        let analyzed = written.analyzed.as_ref().unwrap();
        assert!(analyzed.parsed.errors.is_empty() && analyzed.errors.is_empty(), "{text}");
        let expected: serde_json::Value = serde_json::from_str(spec).unwrap();
        assert_eq!(vegalite_of(analyzed).0, expected.as_object().unwrap(), "{text}");
    }
}

#[test]
fn rewrite_vegalite_needs_a_terminal_query_and_a_json_object() {
    let not_parsed = Some(StatusCode::SCRIPT_NOT_PARSED);
    assert_eq!(parsed_script("").rewrite_vegalite("{}", false).unwrap_err().status, not_parsed);
    assert_eq!(parsed_script("select 1 +").rewrite_vegalite("{}", false).unwrap_err().status, not_parsed);
    let error = parsed_script("select 1; create table t (a int)").rewrite_vegalite("{}", false).unwrap_err();
    assert_eq!(error.message, "the last statement of the script is no query");
    let error = parsed_script("select 1").rewrite_vegalite("[1]", false).unwrap_err();
    assert_eq!(error.message, "the Vega-Lite spec is no JSON object");
    let error = parsed_script("select 1").rewrite_vegalite("{\"mark\":", false).unwrap_err();
    assert!(error.message.starts_with("the Vega-Lite spec is no valid JSON"), "{}", error.message);
}

#[test]
fn formatting_needs_a_parse_unless_requested() {
    use dashql_buffers::formatting::{FormattingConfigT, FormattingDialect, FormattingMode};
    let mut config = FormattingConfigT::default();
    config.dialect = FormattingDialect::HYPER;
    config.mode = FormattingMode::INLINE;
    config.max_width = 80;
    config.indentation_width = 4;

    let catalog = Catalog::new();
    let mut script = Script::new(&catalog);
    script.replace_text("select   a ,b from   t");
    assert_eq!(script.format(&config, false).unwrap_err().status, Some(StatusCode::SCRIPT_NOT_PARSED));
    assert_eq!(script.format(&config, true).unwrap(), "select a, b from t;");
    assert!(script.is_fully_formattable(&config, false).unwrap());

    // A format of an outdated parse is refreshed on request
    script.replace_text("select 2");
    assert_eq!(script.format(&config, false).unwrap(), "select a, b from t;");
    assert_eq!(script.format(&config, true).unwrap(), "select 2;");
}

#[test]
fn formatting_copies_statements_with_syntax_errors() {
    use dashql_buffers::formatting::{FormattingConfigT, FormattingDialect, FormattingMode};
    let mut config = FormattingConfigT::default();
    config.dialect = FormattingDialect::HYPER;
    config.mode = FormattingMode::INLINE;
    config.max_width = 80;
    config.indentation_width = 4;

    let catalog = Catalog::new();
    let mut script = Script::new(&catalog);
    script.replace_text("select   1; selec   2; select   3");
    // The broken statement stays as written instead of vanishing, but the script is not fully formatted
    assert_eq!(script.format(&config, true).unwrap(), "select 1;\n\nselec   2;\n\nselect 3;");
    assert!(!script.is_fully_formattable(&config, false).unwrap());

    script.replace_text("select   1; select   3");
    assert!(script.is_fully_formattable(&config, true).unwrap());
}

#[test]
fn statistics_describe_the_latest_analysis() {
    let catalog = Catalog::new();
    let mut script = Script::new(&catalog);
    script.replace_text("create table t (a int); select a from t;");
    // Before the first analysis only the rope has a size
    let memory = script.memory_statistics();
    assert_eq!(memory.rope_bytes as usize, script.to_text().len());
    assert_eq!(memory.latest_script.scanner_input_bytes, 0);

    script.analyze(&catalog, true).unwrap();
    let memory = script.memory_statistics();
    assert_eq!(memory.rope_bytes as usize, script.to_text().len());
    assert_eq!(memory.latest_script.scanner_input_bytes as usize, script.to_text().len());
    assert!(memory.latest_script.scanner_symbol_bytes > 0);
    assert!(memory.latest_script.scanner_name_dictionary_bytes > 0);
    assert!(memory.latest_script.parser_ast_bytes > 0);
    assert!(memory.latest_script.analyzer_description_bytes > 0);
}

#[test]
fn annotations_read_and_rewrite_through_the_script() {
    use dashql_core::annotation::AnnotationTag;
    let text = "select 1;\n-- @param Sales.\n/* @vis table */\nselect 2";
    let mut script = Script::new(&Catalog::new());
    script.replace_text(text);
    // Without a parse there is no annotation unless the script may parse itself
    assert!(script.read_annotation(1, false).is_err());
    let mut annotation = script.read_annotation(1, true).unwrap();
    assert_eq!(annotation.tags.len(), 2);
    assert!(script.read_annotation(0, false).unwrap().is_empty());
    assert!(script.read_annotation(2, false).is_err());

    annotation.tags[0] = AnnotationTag::with_text("param", "Revenue.");
    assert_eq!(
        script.rewrite_annotation(1, &annotation, false).unwrap(),
        "select 1;\n/**\n * @param\n * Revenue.\n * @vis table\n */\nselect 2"
    );
    // The script keeps its text
    assert_eq!(script.to_text(), text);
    assert_eq!(script.rewrite_annotation(1, &Default::default(), false).unwrap(), "select 1;\nselect 2");
}

#[test]
fn param_tags_go_to_the_first_use_of_the_input() {
    let catalog = Catalog::new();
    let mut script = Script::new(&catalog);
    script.replace_text("select 1;\nselect :min;\nselect :min + 1");
    // Without an analysis the new tag goes to the last statement
    assert_eq!(
        script.rewrite_param_tag("min", Some("10"), true).unwrap(),
        "select 1;\nselect :min;\n/** @param :min = 10 */\nselect :min + 1"
    );
    // The analysis knows the statement that uses the input first
    script.analyze(&catalog, true).unwrap();
    assert_eq!(
        script.rewrite_param_tag("min", Some("10"), false).unwrap(),
        "select 1;\n/** @param :min = 10 */\nselect :min;\nselect :min + 1"
    );
    // An analysis of an older parse is not used
    script.replace_text("select :min;\nselect 2");
    assert_eq!(
        script.rewrite_param_tag("min", Some("'a'"), true).unwrap(),
        "select :min;\n/** @param :min = 'a' */\nselect 2"
    );
    // Removing a value without a tag leaves the text
    assert_eq!(script.rewrite_param_tag("min", None, false).unwrap(), "select :min;\nselect 2");
    assert!(script.rewrite_param_tag("min", Some("1 +"), false).is_err());

    let mut unparsed = Script::new(&catalog);
    unparsed.replace_text("select :min");
    assert_eq!(
        unparsed.rewrite_param_tag("min", Some("1"), false).unwrap_err().status,
        Some(StatusCode::SCRIPT_NOT_PARSED)
    );
}
