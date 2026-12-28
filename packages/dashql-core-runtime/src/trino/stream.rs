//! A query on a Trino channel: the statement, the pages of its results, the QueryInfos of its profile.
//!
//! `TrinoQuery::run` runs the query to its end and reports the schema, the progress and the record batches on the way.
//! It sends its requests over a `TrinoTransport`, dropping the future stops the query here. At Trino it runs on until
//! its `cancel_request` is sent.
//!
//! The query follows the next URIs until Trino stops sending one, the state of the query doesn't end the stream: Trino
//! reports states like PLANNING before the rows and FINISHED while the coordinator still buffers rows. The next page
//! is requested before the current one is translated, Trino fills the page meanwhile.
//!
//! While the profile of the query is shown, the query fetches the QueryInfo with the plans of the stages once the
//! stages exist. Trino reports the operator summaries of a stage (the rows of the plan) once its tasks are done, so
//! the QueryInfo is fetched again whenever the statement stats show more such stages, one request at a time, and once
//! more a second later while a stage with done tasks lacks its summaries. The requests don't hold up the query, a
//! failed one leaves the stages without plan or rows. Once the last page arrived, the query fetches the QueryInfo
//! until it is final, for at most three seconds, then it finishes.

use std::cell::RefCell;
use std::convert::Infallible;
use std::future::Future;
use std::pin::pin;
use std::rc::Rc;

use arrow_array::RecordBatch;
use arrow_schema::SchemaRef;
use futures_util::future::{select, try_join, Either};
use serde_json::Value;

use super::arrow::{rows_to_record_batch, trino_schema, NoTimeZones, TimeZoneOffsets};
use super::error::{TrinoError, TrinoErrorKind, TrinoResult};
use super::protocol::{
    read_query_info, read_result_page, read_statement_response, ResultPageOutcome, TrinoQueryResult, TrinoRequest,
    TrinoRetryPolicy,
};
use crate::host::signal::Notify;
use crate::host::{timeout, Host};
use crate::http::FetchOutcome;
use crate::query::progress::EngineProgressPayload;
use crate::query::{ProfileViewers, QueryExecutionMetrics, QueryExecutionProgress};
use crate::time::Millis;

/// Fetch the QueryInfo again after this long while a stage whose tasks are done has no operator summaries yet
pub const QUERY_INFO_RETRY_MS: u64 = 1000;
/// Wait this long for the final QueryInfo of a finished query
pub const QUERY_INFO_FINAL_TIMEOUT_MS: u64 = 3000;
/// Fetch the QueryInfo of a finished query this often until it is final
pub const QUERY_INFO_FINAL_RETRY_MS: u64 = 200;

/// Sends the requests of a query through the channel of its connection
#[allow(async_fn_in_trait)] // The futures hold values of the host and run on its thread, they are not Send
pub trait TrinoTransport {
    /// Send a request with a fresh access token, the outcome is the response or the failure of the network. Fails if
    /// the request can't be sent, e.g. its URI is invalid or the refresh of the token failed.
    async fn send(&self, request: &TrinoRequest) -> TrinoResult<FetchOutcome>;
}

/// What a query reports, in order
#[derive(Debug, Clone, PartialEq)]
pub enum TrinoEvent {
    /// Trino accepted the statement, the result streams
    Started,
    /// The schema of the result is known, it comes once and before any batch
    Schema(SchemaRef),
    /// The progress of the query
    Progress(QueryExecutionProgress),
    /// A batch of the result
    Batch(RecordBatch),
    /// Something failed that doesn't fail the query, for the log
    Warning { message: String, error: TrinoError },
}

/// Takes the events of a query, a failure stops the query
type Report<'a, E> = &'a dyn Fn(TrinoEvent) -> Result<(), E>;

/// The options of a query
#[derive(Clone)]
pub struct TrinoQueryOptions {
    /// The retries of failed requests of result pages
    pub retry_policy: TrinoRetryPolicy,
    /// The offsets of named time zones for timestamps with time zone
    pub time_zones: Rc<dyn TimeZoneOffsets>,
}

impl Default for TrinoQueryOptions {
    fn default() -> Self {
        Self { retry_policy: TrinoRetryPolicy::default(), time_zones: Rc::new(NoTimeZones) }
    }
}

/// What a query knows of its run at Trino
#[derive(Default)]
struct QueryState {
    /// The id of the query at Trino, empty until the response to the statement
    query_id: String,
    /// The next URI of the latest response, none once the query is done
    next_uri: Option<String>,
    /// The statistics of the latest response
    stats: Option<Value>,
    /// When the latest response arrived
    received_at: Millis,
    /// The schema of the result
    schema: Option<SchemaRef>,
    /// The metrics of the requests and the result
    metrics: QueryExecutionMetrics,
    /// Did a response report the stages of the query?
    has_stages: bool,
    /// Was the QueryInfo with the plans of the stages answered?
    plans_read: bool,
}

/// The response to the statement or a page of results
struct Page {
    result: TrinoQueryResult,
    received_at: Millis,
}

/// A query on a Trino channel
pub struct TrinoQuery<'a, H, T> {
    host: &'a H,
    transport: &'a T,
    /// Say whether the profile is shown
    profile_viewers: &'a ProfileViewers,
    options: TrinoQueryOptions,
    state: RefCell<QueryState>,
    /// A response arrived, more stages may be done
    progressed: Notify,
}

/// Are the tasks of a stage done? A stage waits for the query in PENDING and finishes with it.
fn is_stage_done(state: Option<&str>) -> bool {
    matches!(state, Some("PENDING" | "FINISHED"))
}

/// The root of the stages of the statistics of a response, none before Trino planned the query
fn root_stage(stats: Option<&Value>) -> Option<&Value> {
    stats.and_then(|stats| stats.get("rootStage")).filter(|stage| !stage.is_null())
}

/// The stages of the statement stats whose tasks are done
pub fn count_done_stages(stage: &Value) -> usize {
    let own = usize::from(is_stage_done(stage.get("state").and_then(Value::as_str)));
    let children =
        stage.get("subStages").and_then(Value::as_array).map_or(0, |stages| stages.iter().map(count_done_stages).sum());
    own + children
}

/// Does a QueryInfo have a stage whose tasks are done but that reports no operator summaries yet? Right after a stage
/// turned PENDING, Trino may still wait for the final infos of its tasks.
pub fn lacks_operator_summaries(info: &Value) -> bool {
    let stages = info.pointer("/stages/stages").and_then(Value::as_array);
    stages.is_some_and(|stages| {
        stages.iter().any(|stage| {
            let summaries =
                stage.pointer("/stageStats/operatorSummaries").and_then(Value::as_array).map_or(0, Vec::len);
            is_stage_done(stage.get("state").and_then(Value::as_str)) && summaries == 0
        })
    })
}

/// Is a QueryInfo final? A finished query is once Trino collected the final infos of its tasks, a failed one may
/// never be.
pub fn is_final_query_info(info: &Value) -> bool {
    match info.get("state").and_then(Value::as_str) {
        Some("FAILED") => true,
        Some("FINISHED") => info.get("finalQueryInfo").and_then(Value::as_bool) == Some(true),
        _ => false,
    }
}

/// The execution progress of the statistics of a response that arrived at a time
pub fn derive_progress(
    stats: Option<&Value>,
    metrics: &QueryExecutionMetrics,
    received_at: Millis,
) -> QueryExecutionProgress {
    let number = |key: &str| stats.and_then(|stats| stats.get(key)).and_then(Value::as_f64);
    QueryExecutionProgress {
        is_queued: stats.and_then(|stats| stats.get("queued")).and_then(Value::as_bool),
        progress_percent: number("progressPercentage"),
        result_rows: None,
        rows_processed: number("processedRows").map(|rows| rows.max(0.0) as u64),
        execution_time_ms: number("elapsedTimeMillis").map(|ms| ms as i64),
        metrics: metrics.clone(),
        phase: stats.and_then(|stats| stats.get("state")).and_then(Value::as_str).map(str::to_string),
        engine_progress: stats
            .map(|stats| EngineProgressPayload::TrinoStatementStats { stats: stats.clone(), received_at }),
        profile_progress: None,
    }
}

impl<'a, H: Host, T: TrinoTransport> TrinoQuery<'a, H, T> {
    pub fn new(host: &'a H, transport: &'a T, profile_viewers: &'a ProfileViewers, options: TrinoQueryOptions) -> Self {
        Self { host, transport, profile_viewers, options, state: RefCell::default(), progressed: Notify::default() }
    }

    /// The schema of the result, once it is known
    pub fn schema(&self) -> Option<SchemaRef> {
        self.state.borrow().schema.clone()
    }

    /// The metrics of the requests and the result
    pub fn metrics(&self) -> QueryExecutionMetrics {
        self.state.borrow().metrics.clone()
    }

    /// The request that cancels the query at Trino, none for a query without a next URI, which is done already. Read
    /// the outcome with `read_cancel_response`.
    pub fn cancel_request(&self) -> Option<TrinoRequest> {
        self.state.borrow().next_uri.clone().map(|next_uri| TrinoRequest::CancelQuery { next_uri })
    }

    /// Run a statement to the end of its result
    pub async fn run<E: From<TrinoError>>(
        &self,
        text: &str,
        report: impl Fn(TrinoEvent) -> Result<(), E>,
    ) -> Result<(), E> {
        {
            // The profile is followed next to the pages, for as long as they arrive
            let pages = pin!(self.read_pages(text, &report));
            let profile = pin!(self.follow_profile(&report));
            match select(pages, profile).await {
                Either::Left((pages, _)) => pages?,
                Either::Right((Err(error), _)) => return Err(error),
                Either::Right((Ok(never), _)) => match never {},
            }
        }
        if self.profile_viewers.profile_shown() && self.state.borrow().has_stages {
            let info = self.read_final_query_info(&report);
            if let Some(read) = timeout(self.host, QUERY_INFO_FINAL_TIMEOUT_MS as f64, info).await {
                read?;
            }
        }
        Ok(())
    }

    // The pages

    /// Post the statement and report the pages of its result
    async fn read_pages<E: From<TrinoError>>(&self, text: &str, report: Report<'_, E>) -> Result<(), E> {
        let mut page = self.counted(self.post_statement(text)).await?;
        self.accept(&page)?;
        report(TrinoEvent::Started)?;
        loop {
            let next_uri = page.result.next_uri.take();
            let next = async {
                match next_uri {
                    Some(next_uri) => self.counted(self.fetch_page(next_uri, report)).await.map(Some),
                    None => Ok(None),
                }
            };
            // The request of the next page goes out first, Trino fills the page while this one is translated
            let (next, ()) = try_join(next, async { self.report_page(page.result, report) }).await?;
            let Some(next) = next else { return Ok(()) };
            self.accept(&next)?;
            page = next;
        }
    }

    /// Post the statement, it is not retried
    async fn post_statement(&self, text: &str) -> TrinoResult<TrinoQueryResult> {
        match self.transport.send(&TrinoRequest::SubmitStatement { text: text.to_string() }).await? {
            FetchOutcome::Response(response) => read_statement_response(&response),
            FetchOutcome::NetworkError(message) => Err(TrinoError::new(TrinoErrorKind::Network, message)),
        }
    }

    /// Fetch a page of results, a failed request is retried after a delay
    async fn fetch_page<E: From<TrinoError>>(
        &self,
        next_uri: String,
        report: Report<'_, E>,
    ) -> Result<TrinoQueryResult, E> {
        let request = TrinoRequest::FetchResults { next_uri };
        let mut attempt = 1;
        loop {
            let outcome = self.transport.send(&request).await?;
            match read_result_page(&outcome, attempt, &self.options.retry_policy) {
                ResultPageOutcome::Page(page) => return Ok(page),
                ResultPageOutcome::Failed(error) => return Err(error.into()),
                ResultPageOutcome::Retry { delay_ms } => {
                    let mut error = TrinoError::new(TrinoErrorKind::Network, "A request of query results failed");
                    error.data.insert("attempt".into(), attempt.to_string());
                    if let FetchOutcome::Response(response) = &outcome {
                        error.data.insert("status".into(), response.status.to_string());
                    }
                    report(TrinoEvent::Warning { message: "Retrying a request of query results".into(), error })?;
                    self.host.sleep(delay_ms as f64).await;
                    attempt += 1;
                }
            }
        }
    }

    /// Count the request of the statement or a page with its retries. A page that reports an error counts as failed.
    async fn counted<E>(&self, request: impl Future<Output = Result<TrinoQueryResult, E>>) -> Result<Page, E> {
        self.state.borrow_mut().metrics.total_query_requests_started += 1;
        let started_at = self.now();
        let result = request.await;
        let received_at = self.now();
        let metrics = &mut self.state.borrow_mut().metrics;
        metrics.total_query_request_duration_ms += received_at - started_at;
        match &result {
            Ok(page) if page.error.is_none() => metrics.total_query_requests_succeeded += 1,
            _ => metrics.total_query_requests_failed += 1,
        }
        Ok(Page { result: result?, received_at })
    }

    /// Take over what a page says of the query, fails with the error that it reports
    fn accept(&self, page: &Page) -> TrinoResult<()> {
        {
            let mut state = self.state.borrow_mut();
            if !page.result.id.is_empty() {
                state.query_id = page.result.id.clone();
            }
            state.next_uri = page.result.next_uri.clone();
            state.stats = page.result.stats.clone();
            state.received_at = page.received_at;
            state.has_stages |= root_stage(state.stats.as_ref()).is_some();
        }
        self.progressed.notify();
        page.result.error.as_ref().map_or(Ok(()), |error| Err(error.to_error()))
    }

    /// Translate a page and report its progress and its rows
    fn report_page<E: From<TrinoError>>(&self, page: TrinoQueryResult, report: Report<'_, E>) -> Result<(), E> {
        if let Some(columns) = page.columns.filter(|_| self.schema().is_none()) {
            let schema = trino_schema(&columns);
            self.state.borrow_mut().schema = Some(schema.clone());
            report(TrinoEvent::Schema(schema))?;
        }
        let Some(rows) = page.data else {
            return report(TrinoEvent::Progress(self.progress()));
        };
        let schema = self.schema().ok_or_else(|| TrinoError::protocol("Result schema is missing"))?;
        let batch = rows_to_record_batch(&schema, &rows, self.options.time_zones.as_ref())?;
        {
            let metrics = &mut self.state.borrow_mut().metrics;
            metrics.total_batches_received += 1;
            metrics.total_rows_received += batch.num_rows() as u64;
        }
        report(TrinoEvent::Progress(self.progress()))?;
        report(TrinoEvent::Batch(batch))
    }

    /// The progress of the latest response
    fn progress(&self) -> QueryExecutionProgress {
        let state = self.state.borrow();
        derive_progress(state.stats.as_ref(), &state.metrics, state.received_at)
    }

    fn now(&self) -> Millis {
        self.host.now() as Millis
    }

    // The profile

    /// Fetch the plans of the stages once they exist and the profile is shown, and their operator summaries whenever
    /// more stages are done. Runs until it is dropped, only a failed report ends it.
    async fn follow_profile<E: From<TrinoError>>(&self, report: Report<'_, E>) -> Result<Infallible, E> {
        let mut covered = self.more_done_stages(None).await;
        let mut incomplete = self.read_query_info(report).await?.as_ref().is_some_and(lacks_operator_summaries);
        loop {
            let more = self.more_done_stages(covered);
            if incomplete {
                // Trino may still wait for the final infos of the tasks, look again shortly
                match timeout(self.host, QUERY_INFO_RETRY_MS as f64, more).await {
                    Some(done) => covered = done,
                    None if self.profile_viewers.profile_shown() => {}
                    None => {
                        incomplete = false;
                        continue;
                    }
                }
            } else {
                covered = more.await;
            }
            incomplete = self.read_query_info(report).await?.as_ref().is_some_and(lacks_operator_summaries);
        }
    }

    /// Wait until more stages are done than a number and the profile is shown, for none until there are stages
    async fn more_done_stages(&self, than: Option<usize>) -> Option<usize> {
        self.progressed.until(|| self.done_stages() > than).await;
        self.profile_viewers.until_profile_shown().await;
        self.done_stages().max(than)
    }

    /// The stages whose tasks are done, none before there are stages
    fn done_stages(&self) -> Option<usize> {
        root_stage(self.state.borrow().stats.as_ref()).map(count_done_stages)
    }

    /// Fetch the QueryInfo and report it: the first time for the plans of the stages, later for their operator
    /// summaries. None if it failed, which doesn't fail the query.
    async fn read_query_info<E: From<TrinoError>>(&self, report: Report<'_, E>) -> Result<Option<Value>, E> {
        let request = TrinoRequest::FetchQueryInfo { query_id: self.state.borrow().query_id.clone() };
        let info = match self.transport.send(&request).await {
            Ok(FetchOutcome::Response(response)) => read_query_info(&response),
            Ok(FetchOutcome::NetworkError(message)) => Err(TrinoError::new(TrinoErrorKind::Network, message)),
            Err(error) => Err(error),
        };
        let plans = !std::mem::replace(&mut self.state.borrow_mut().plans_read, true);
        match info {
            Ok(info) => {
                let (payload, received_at) = (info.clone(), self.now());
                let mut progress = self.progress();
                progress.engine_progress = Some(if plans {
                    EngineProgressPayload::TrinoQueryInfo { info: payload, received_at }
                } else {
                    EngineProgressPayload::TrinoQueryInfoStats { info: payload, received_at }
                });
                report(TrinoEvent::Progress(progress))?;
                Ok(Some(info))
            }
            Err(error) => {
                if plans {
                    report(TrinoEvent::Warning { message: "Failed to fetch the query plan".into(), error })?;
                }
                Ok(None)
            }
        }
    }

    /// Fetch the QueryInfo of the finished query until it is final or a request fails
    async fn read_final_query_info<E: From<TrinoError>>(&self, report: Report<'_, E>) -> Result<(), E> {
        while let Some(info) = self.read_query_info(report).await? {
            if is_final_query_info(&info) {
                break;
            }
            self.host.sleep(QUERY_INFO_FINAL_RETRY_MS as f64).await;
        }
        Ok(())
    }
}
