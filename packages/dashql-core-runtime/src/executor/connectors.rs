//! The connectors of the executor: how a query of a target streams its result.
//!
//! Every connector is an async function that reads the result to its end: `TrinoQuery` for Trino, `HyperResultReader`
//! for the HTTP API of Hyper, the messages of a channel of the host with the metrics of its batches. It reports
//! `Running` once the result streams, its progress and the parts of its result. The function runs under the token of the
//! query: a cancellation drops it with its requests and timers, then the query is cancelled at the backend. No connector
//! keeps a part of the result: a page of Trino is written as the next part of an Arrow IPC stream and handed to the host,
//! a chunk of Hyper is handed on as it is.

use std::cell::{Cell, RefCell};
use std::future::Future;
use std::pin::pin;
use std::rc::Rc;

use arrow_array::RecordBatch;
use arrow_schema::SchemaRef;

use super::ipc::IpcStreamWriter;
use super::{
    ChannelMessage, ExecutorHost, ExecutorRun, FailureKind, QueryEvent, QueryFailure, QueryTarget, LOG_TARGET,
};
use crate::connections::DetailedError;
use crate::host::{timeout, HostError, LogLevel};
use crate::http::{Body, CancellationToken, FetchOutcome, Headers, HttpRequest, HttpResponse};
use crate::hyper::{HyperError, HyperHttpChannel, HyperResultReader, ReadError, ResultEvent};
use crate::query::progress::QueryProgressModel;
use crate::query::{QueryExecutionMetrics, QueryExecutionProgress};
use crate::trino::{
    read_cancel_response, SharedTrinoChannel, TrinoEvent, TrinoQuery, TrinoQueryOptions, TrinoRequest, TrinoResult,
    TrinoTransport,
};
use dashql_buffers::profile::ProfileLayoutConfig;

/// A failure to write the Arrow IPC stream of a result
fn write_failure(message: String) -> QueryFailure {
    QueryFailure::new(FailureKind::Error, message)
}

/// The end of a result stream, the host holds its parts
pub struct StreamEnd {
    /// The metrics of the stream
    pub metrics: QueryExecutionMetrics,
}

/// What a connector reports to while it streams a result. Futures of the connector share it, no borrow of its state
/// is held while the host is called.
pub struct StreamContext<H: ExecutorHost> {
    host: Rc<H>,
    run: Rc<H::Run>,
    /// The token of the run
    token: CancellationToken,
    publish: bool,
    log_details: Vec<(String, String)>,
    /// Did the result start to stream?
    started: Cell<bool>,
    /// The schema of a result that the module converts to Arrow
    schema: RefCell<Option<SchemaRef>>,
    /// The Arrow IPC stream of a converted result, once its first part was written
    writer: RefCell<Option<IpcStreamWriter>>,
    metrics: RefCell<QueryExecutionMetrics>,
    /// The layout of the plan of the progress, none for the default one
    progress_layout: Option<ProfileLayoutConfig>,
    /// The progress model of the query, created with the first payload of the engine
    progress_model: RefCell<Option<QueryProgressModel>>,
}

impl<H: ExecutorHost> StreamContext<H> {
    pub(crate) fn new(
        host: Rc<H>,
        run: Rc<H::Run>,
        publish: bool,
        log_details: Vec<(String, String)>,
        progress_layout: Option<ProfileLayoutConfig>,
    ) -> Self {
        let token = run.token().clone();
        Self {
            host,
            run,
            token,
            publish,
            log_details,
            started: Cell::new(false),
            schema: RefCell::default(),
            writer: RefCell::default(),
            metrics: RefCell::default(),
            progress_layout,
            progress_model: RefCell::default(),
        }
    }

    /// The metrics of the stream, none before it started
    pub(crate) fn metrics_if_started(&self) -> Option<QueryExecutionMetrics> {
        self.started.get().then(|| self.metrics())
    }

    /// The metrics of the stream so far
    fn metrics(&self) -> QueryExecutionMetrics {
        self.metrics.borrow().clone()
    }

    fn report(&self, event: QueryEvent) {
        self.host.report(&self.run, event);
    }

    /// Hand the next part of the result stream to the host
    fn push(&self, part: Body) -> Result<(), QueryFailure> {
        self.host.push_result(&self.run, part).map_err(|error| QueryFailure::from_host(&error))
    }

    fn log(&self, level: LogLevel, message: &str, details: Vec<(String, String)>, target: &str) {
        let mut all = self.log_details.clone();
        all.push(("query".to_string(), self.run.query_id().to_string()));
        all.extend(details);
        self.report(QueryEvent::Log { level, message: message.to_string(), details: all, target: target.to_string() });
    }

    /// The result streams
    fn running(&self) {
        if !self.started.replace(true) {
            self.log(LogLevel::Debug, "Received query results", Vec::new(), LOG_TARGET);
            self.report(QueryEvent::Running);
        }
    }

    /// The backend reported progress. Its engine payload goes into the progress model of the query, the update
    /// carries the structured progress instead. A malformed payload is logged, the update keeps the structured
    /// progress of the previous one then.
    fn progress(&self, mut progress: QueryExecutionProgress) {
        if let Some(payload) = progress.engine_progress.take() {
            let applied = {
                let mut model = self.progress_model.borrow_mut();
                let layout = self.progress_layout.as_ref();
                let model = model.get_or_insert_with(|| QueryProgressModel::new(payload.engine(), layout));
                model.apply(payload).cloned()
            };
            match applied {
                Ok(profile) => progress.profile_progress = Some(profile),
                Err(error) => {
                    let details = vec![("error".to_string(), error.to_string())];
                    self.log(LogLevel::Warn, "Failed to apply the progress of the engine", details, LOG_TARGET);
                }
            }
        }
        self.report(QueryEvent::Progress(Box::new(progress)));
    }

    /// Write a part of the Arrow IPC stream of a converted result. The stream starts with the schema of the result.
    fn write(
        &self,
        schema: SchemaRef,
        write: impl FnOnce(&mut IpcStreamWriter) -> Result<Vec<u8>, String>,
    ) -> Result<Vec<u8>, QueryFailure> {
        let schema = self.schema.borrow_mut().get_or_insert(schema).clone();
        let mut writer = self.writer.borrow_mut();
        let writer = match &mut *writer {
            Some(writer) => writer,
            none => none.insert(IpcStreamWriter::new(&schema).map_err(write_failure)?),
        };
        write(writer).map_err(write_failure)
    }

    /// A page that the module converted to a batch arrived, the metrics count it already. The batch goes to the host
    /// as the next part of the stream.
    fn batch(&self, batch: RecordBatch) -> Result<(), QueryFailure> {
        if !self.publish {
            return Ok(());
        }
        let details = vec![
            ("batchColumns".to_string(), batch.num_columns().to_string()),
            ("batchRows".to_string(), batch.num_rows().to_string()),
        ];
        self.log(LogLevel::Debug, "Received result batch", details, LOG_TARGET);
        let part = self.write(batch.schema(), |writer| writer.write(&batch))?;
        drop(batch);
        self.push(Body::Bytes(part))?;
        self.report(QueryEvent::ReceivedBatch(self.metrics()));
        Ok(())
    }

    /// A part of the Arrow IPC stream of the result arrived, the metrics count it already. It goes to the host as it
    /// is.
    fn part(&self, body: Body) -> Result<(), QueryFailure> {
        if !self.publish {
            return Ok(());
        }
        let details = vec![("bytes".to_string(), body.len().to_string())];
        self.log(LogLevel::Debug, "Received result chunk", details, LOG_TARGET);
        self.push(body)?;
        self.report(QueryEvent::ReceivedBatch(self.metrics()));
        Ok(())
    }

    /// A batch arrived at the host, the metrics count it already
    fn host_batch(&self) {
        if self.publish {
            self.report(QueryEvent::ReceivedBatch(self.metrics()));
        }
    }

    /// The end of the stream. A converted result ends its Arrow IPC stream, with the schema if no batch came.
    fn end(&self) -> Result<StreamEnd, QueryFailure> {
        let schema = self.schema.borrow().clone();
        if let Some(schema) = schema.filter(|_| self.publish) {
            let part = self.write(schema, IpcStreamWriter::finish)?;
            self.push(Body::Bytes(part))?;
        }
        self.writer.take();
        Ok(StreamEnd { metrics: self.metrics() })
    }

    /// Log a backend that failed to cancel a query, the query ends all the same
    fn cancel_failed(&self, message: &str) {
        let details = vec![("error".to_string(), message.to_string())];
        self.log(LogLevel::Warn, "Failed to cancel query at the backend", details, LOG_TARGET);
    }

    /// Cancel the query at the backend with a request of its connector. The request is sent with a token of its own
    /// and given up after `BACKEND_CANCEL_TIMEOUT_MS`, a failure is logged.
    async fn cancel_at_backend(
        &self,
        request: HttpRequest,
        read_response: impl FnOnce(HttpResponse) -> Result<(), String>,
    ) {
        let response = self.host.fetch(request, &CancellationToken::new());
        let cancelled = match timeout(&*self.host, BACKEND_CANCEL_TIMEOUT_MS, response).await {
            None => Err("The cancellation at the backend timed out".to_string()),
            Some(Err(error)) => Err(error.message().to_string()),
            Some(Ok(response)) => read_response(response),
        };
        if let Err(message) = cancelled {
            self.cancel_failed(&message);
        }
    }
}

/// How long the cancellation of a query at the backend may take. The query ends either way, a cancellation that takes
/// longer, e.g. once the network is gone, is given up and logged, so that a stopped run never waits for it.
pub const BACKEND_CANCEL_TIMEOUT_MS: f64 = 10.0 * 1000.0;

/// Stream the result of a query on its target. None if a channel of the host returned no result.
pub async fn run<H: ExecutorHost>(
    context: &StreamContext<H>,
    target: &QueryTarget,
    text: &str,
) -> Result<Option<StreamEnd>, QueryFailure> {
    match target {
        QueryTarget::Host => run_host_channel(context).await,
        QueryTarget::Trino(channel) => run_trino(context, channel, text).await.map(Some),
        QueryTarget::HyperHttp { channel, auth } => run_hyper(context, channel, auth, text).await.map(Some),
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Trino
// ---------------------------------------------------------------------------------------------------------------------

/// The requests of a Trino query on the channel of its connection
struct ChannelTransport<'a, H: ExecutorHost> {
    context: &'a StreamContext<H>,
    channel: &'a SharedTrinoChannel,
}

impl<H: ExecutorHost> TrinoTransport for ChannelTransport<'_, H> {
    /// Send a request once the access token of the channel is fresh. A token about to expire is refreshed once for
    /// every query of the channel, the host hears how a refresh that this query started ended.
    async fn send(&self, request: &TrinoRequest) -> TrinoResult<FetchOutcome> {
        let StreamContext { host, run, token, .. } = self.context;
        let ended = (host.clone(), run.clone());
        let on_end = move |refreshed: &TrinoResult<()>| {
            let outcome = refreshed.clone();
            let outcome = outcome.map_err(|error| DetailedError { message: error.message, data: error.data });
            ended.0.token_refresh_ended(&ended.1, outcome);
        };
        self.channel.fresh(host, on_end).await?;
        Ok(host.fetch(self.channel.http_request(request)?, token).await.into())
    }
}

/// Stream the result of a Trino query to its end
async fn run_trino<H: ExecutorHost>(
    context: &StreamContext<H>,
    channel: &SharedTrinoChannel,
    text: &str,
) -> Result<StreamEnd, QueryFailure> {
    let options = TrinoQueryOptions { time_zones: context.host.time_zones(), ..Default::default() };
    let transport = ChannelTransport { context, channel };
    let query = TrinoQuery::new(&*context.host, &transport, context.run.profile_viewers(), options);
    let streamed = context
        .token
        .run(query.run(text, |event| {
            match event {
                TrinoEvent::Started => {
                    context.metrics.replace(query.metrics());
                    context.running();
                }
                TrinoEvent::Schema(schema) => {
                    context.schema.borrow_mut().get_or_insert(schema);
                }
                TrinoEvent::Progress(progress) => {
                    context.metrics.replace(progress.metrics.clone());
                    context.progress(progress);
                }
                TrinoEvent::Batch(batch) => context.batch(batch)?,
                TrinoEvent::Warning { message, error } => {
                    let mut details = vec![("error".to_string(), error.message)];
                    details.extend(error.data);
                    context.log(LogLevel::Warn, &message, details, "trino_channel");
                }
            }
            Ok(())
        }))
        .await
        .unwrap_or_else(|| Err(QueryFailure::cancelled()));
    context.metrics.replace(query.metrics());
    let Err(failure) = streamed else { return context.end() };
    // A cancelled query or one that failed while Trino may still run it stops at the backend
    if let Some(request) = query.cancel_request() {
        match channel.http_request(&request) {
            Ok(request) => {
                let read = |response| read_cancel_response(&FetchOutcome::Response(response)).map_err(|e| e.message);
                context.cancel_at_backend(request, read).await
            }
            Err(error) => context.cancel_failed(&error.message),
        }
    }
    Err(failure)
}

// ---------------------------------------------------------------------------------------------------------------------
// Hyper over HTTP
// ---------------------------------------------------------------------------------------------------------------------

/// A result of Hyper that broke off
struct BrokenResult {
    failure: QueryFailure,
    /// May Hyper still run the query? It doesn't after an error of the query.
    at_backend: bool,
}

impl From<QueryFailure> for BrokenResult {
    fn from(failure: QueryFailure) -> Self {
        Self { failure, at_backend: true }
    }
}

impl From<ReadError> for BrokenResult {
    fn from(error: ReadError) -> Self {
        match error {
            ReadError::Host(error) => QueryFailure::from_host(&error).into(),
            ReadError::Hyper(error) => {
                Self { at_backend: !matches!(error, HyperError::Query(_)), failure: error.into() }
            }
        }
    }
}

/// Stream the result of a Hyper query to its end
async fn run_hyper<H: ExecutorHost>(
    context: &StreamContext<H>,
    channel: &HyperHttpChannel,
    auth: &Headers,
    text: &str,
) -> Result<StreamEnd, QueryFailure> {
    let StreamContext { host, token, .. } = context;
    let response = token
        .run(host.fetch_result(channel.execute_query(text, auth), token))
        .await
        .ok_or_else(QueryFailure::cancelled)?
        .map_err(|error| QueryFailure::from_host(&error))?;
    let mut reader = channel.open_result(host, token, response)?;
    context.running();
    let mut auth = auth.clone();
    let streamed = token
        .run(stream_hyper(context, &mut reader, &mut auth))
        .await
        .unwrap_or_else(|| Err(QueryFailure::cancelled().into()));
    let Err(BrokenResult { failure, at_backend }) = streamed else { return context.end() };
    // A cancelled query, or one whose result broke off while Hyper may still run it, stops at the backend
    if at_backend {
        let read = |response| crate::hyper::read_cancel_response(&response).map_err(|error| error.message());
        context.cancel_at_backend(reader.into_cancel_request(&auth), read).await;
    }
    Err(failure)
}

/// Hand the chunks of the result of a Hyper query to the host
async fn stream_hyper<H: ExecutorHost>(
    context: &StreamContext<H>,
    reader: &mut HyperResultReader<H>,
    auth: &mut Headers,
) -> Result<(), BrokenResult> {
    loop {
        // The auth headers of the channel may change while a result streams, e.g. a token that is refreshed
        let headers = context.host.channel_auth(&context.run).await;
        if let Some(headers) = headers.map_err(|error| QueryFailure::from_host(&error))? {
            *auth = headers;
        }
        let Some(event) = reader.next(auth).await? else { return Ok(()) };
        context.metrics.borrow_mut().total_data_bytes_received = reader.metrics().total_data_bytes_received;
        match event {
            ResultEvent::Progress(mut progress) => {
                progress.metrics = context.metrics();
                context.progress(progress);
            }
            // The chunks count as the batches until the host counts the batches of the result
            ResultEvent::Chunk(body) => {
                context.metrics.borrow_mut().total_batches_received += 1;
                context.part(body)?;
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Channels of the host
// ---------------------------------------------------------------------------------------------------------------------

/// Wait for a call of the channel of a query. A cancellation stops the query of the channel: one that the channel still
/// opens, or its stream at the backend. The call ends with it, e.g. the open fails or returns a stream after all, so
/// its output comes with whether the query was cancelled.
async fn channel_call<H: ExecutorHost, T>(
    context: &StreamContext<H>,
    call: impl Future<Output = Result<T, HostError>>,
) -> (Result<T, HostError>, bool) {
    let mut call = pin!(call);
    if let Some(output) = context.token.run(&mut call).await {
        return (output, false);
    }
    cancel_host_channel(context).await;
    (call.await, true)
}

/// Cancel the query of a channel: one that the channel still opens, or its stream at the backend. A failure is logged.
async fn cancel_host_channel<H: ExecutorHost>(context: &StreamContext<H>) {
    if let Err(error) = context.host.channel_cancel(&context.run).await {
        context.cancel_failed(error.message());
    }
}

/// Follow the result of a query on a channel of the host to its end, none if the channel returned no result
async fn run_host_channel<H: ExecutorHost>(context: &StreamContext<H>) -> Result<Option<StreamEnd>, QueryFailure> {
    let StreamContext { host, run, .. } = context;
    // A cancel while the channel opens the query, e.g. while it waits for the query before it, stops it there. The
    // channel may return a stream all the same, the stream is cancelled then.
    let (opened, cancelled) = channel_call(context, host.channel_open(run)).await;
    if cancelled {
        if opened.is_ok_and(|has_stream| has_stream) {
            cancel_host_channel(context).await;
        }
        return Err(QueryFailure::cancelled());
    }
    if !opened.map_err(|error| QueryFailure::from_host(&error))? {
        return Ok(None);
    }
    context.running();
    loop {
        let (message, cancelled) = channel_call(context, host.channel_next(run)).await;
        if cancelled {
            return Err(QueryFailure::cancelled());
        }
        match message.map_err(|error| QueryFailure::from_host(&error))? {
            ChannelMessage::Progress(progress) => context.progress(*progress),
            ChannelMessage::Batch { metrics } => {
                context.metrics.replace(metrics);
                context.host_batch();
            }
            ChannelMessage::End { metrics } => {
                context.metrics.replace(metrics);
                return context.end().map(Some);
            }
        }
    }
}
