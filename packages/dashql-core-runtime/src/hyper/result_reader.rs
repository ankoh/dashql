//! The result of a query of the HTTP API of Hyper.
//!
//! The query response holds the status of the query and, once the results are produced, the first chunk of the result.
//! The reader fetches the other chunks, up to a number of them in parallel, and passes them on in the order of the
//! result without reading them: the chunks are parts of one Arrow IPC stream, and the host builds the result from them.
//! The reader reads only the status of the query. While the query runs and no chunk is announced, it polls the status.
//! Every status, of a chunk or a poll, is merged into the status so far and reported as progress.

use std::collections::VecDeque;
use std::rc::Rc;

use futures_util::stream::{FuturesOrdered, StreamExt};

use super::client::{
    read_query_response, read_status_response, GetQueryChunkParams, GetQueryStatusParams, HyperHttpClient,
};
use super::error::HyperError;
use super::status::QueryStatus;
use crate::host::{HostError, LocalFuture};
use crate::http::{Body, CancellationToken, Headers, HostBytes, HttpHost, HttpRequest, HttpResponse};
use crate::query::{QueryExecutionMetrics, QueryExecutionProgress};

/// How long the server may wait for a new status when the reader polls
pub const CHUNK_POLL_DELAY_MS: u64 = 250;
/// The chunks that a reader fetches in parallel by default
pub const DEFAULT_PARALLEL_CHUNKS: usize = 4;

/// What a reader reports
#[derive(Debug, Clone, PartialEq)]
pub enum ResultEvent {
    /// The status of the query changed
    Progress(QueryExecutionProgress),
    /// The next chunk of the result: a part of its Arrow IPC stream. A message may span chunks, a chunk may repeat
    /// the schema or end with an end-of-stream marker.
    Chunk(Body),
}

/// Why the result of a query broke off
#[derive(Debug)]
pub enum ReadError {
    /// The host failed a request, e.g. the network is gone
    Host(HostError),
    /// The server answered with an error, or in a way that the reader doesn't understand
    Hyper(HyperError),
}

impl From<HostError> for ReadError {
    fn from(error: HostError) -> Self {
        Self::Host(error)
    }
}

impl From<HyperError> for ReadError {
    /// An error response of the server is a query error if the module recognizes the error
    fn from(error: HyperError) -> Self {
        Self::Hyper(error.recognized())
    }
}

/// The reader of the result of a query. Dropping it aborts its requests.
pub struct HyperResultReader<H: HttpHost> {
    host: Rc<H>,
    /// Cancels the requests
    token: CancellationToken,
    client: HyperHttpClient,
    query_id: String,
    /// The status so far
    status: QueryStatus,
    /// The chunks in flight at most
    parallel_chunks: usize,
    /// The index of the next chunk to fetch
    next_chunk: u64,
    /// Did a request or the query response ask for the schema already?
    schema_requested: bool,
    /// The chunks in flight, in the order of the result
    chunks: FuturesOrdered<LocalFuture<Result<HttpResponse, HostError>>>,
    /// The metrics of the response stream
    metrics: QueryExecutionMetrics,
    /// What the last response brought and `next` didn't return yet
    events: VecDeque<ResultEvent>,
}

impl<H: HttpHost> HyperResultReader<H> {
    /// The reader of the result of a query response. The response must name its query in its status header. The body
    /// is the first chunk of the result if it isn't empty. The first event is the progress of the status.
    pub fn new(
        host: &Rc<H>,
        token: &CancellationToken,
        client: HyperHttpClient,
        mut response: HttpResponse,
        parallel_chunks: usize,
    ) -> Result<Self, HyperError> {
        let host_body = response.host_body.take();
        let response = read_query_response(response).map_err(HyperError::recognized)?;
        let status = response
            .status
            .filter(|status| !status.query_id.is_empty())
            .ok_or_else(|| HyperError::Protocol("v3 query response missing status header".to_string()))?;
        let initial = body_of(host_body, response.body);
        let mut reader = Self {
            host: host.clone(),
            token: token.clone(),
            client,
            query_id: status.query_id.clone(),
            status,
            parallel_chunks: parallel_chunks.max(1),
            next_chunk: if initial.is_empty() { 0 } else { 1 },
            schema_requested: !initial.is_empty(),
            chunks: FuturesOrdered::new(),
            metrics: QueryExecutionMetrics::default(),
            events: VecDeque::new(),
        };
        reader.report_progress();
        reader.report_chunk(initial);
        Ok(reader)
    }

    /// The next event of the result, none once it is read to the end. The auth headers go on the requests that the
    /// call sends.
    pub async fn next(&mut self, auth: &Headers) -> Result<Option<ResultEvent>, ReadError> {
        loop {
            // The next chunks are on their way while the caller handles the event
            self.prefetch(auth);
            if let Some(event) = self.events.pop_front() {
                return Ok(Some(event));
            }
            if let Some(response) = self.chunks.next().await {
                self.read_chunk(response?)?;
            } else if self.status.completion_status.is_completed() {
                return Ok(None);
            } else {
                // No chunks yet and the query still runs
                self.poll_status(auth).await?;
            }
        }
    }

    /// Fetch the announced chunks, up to the chunks in parallel
    fn prefetch(&mut self, auth: &Headers) {
        while self.chunks.len() < self.parallel_chunks && self.next_chunk < self.status.chunks() {
            let params = GetQueryChunkParams {
                query_id: self.query_id.clone(),
                chunk_id: self.next_chunk,
                omit_schema: self.schema_requested,
            };
            self.next_chunk += 1;
            self.schema_requested = true;
            let request = self.client.get_query_chunk(&params, None, auth);
            self.chunks.push_back(Box::pin(self.host.fetch_result(request, &self.token)));
        }
    }

    /// Read the response of a chunk, its status and its body
    fn read_chunk(&mut self, mut response: HttpResponse) -> Result<(), HyperError> {
        let host_body = response.host_body.take();
        let response = read_query_response(response)?;
        if let Some(status) = response.status {
            self.merge_status(&status);
        }
        self.report_chunk(body_of(host_body, response.body));
        Ok(())
    }

    /// Ask for the status of the query, the server waits a moment for a new one
    async fn poll_status(&mut self, auth: &Headers) -> Result<(), ReadError> {
        let params = GetQueryStatusParams { query_id: self.query_id.clone(), wait_time_ms: Some(CHUNK_POLL_DELAY_MS) };
        let response = self.host.fetch(self.client.get_query_status(&params, auth), &self.token).await?;
        self.merge_status(&read_status_response(&response)?);
        Ok(())
    }

    fn merge_status(&mut self, status: &QueryStatus) {
        self.status = self.status.merge(status);
        self.report_progress();
    }

    fn report_progress(&mut self) {
        let progress = self.status.progress_update(&self.metrics, self.host.now() as i64);
        self.events.push_back(ResultEvent::Progress(progress));
    }

    /// Pass a chunk on, an empty one is left out
    fn report_chunk(&mut self, body: Body) {
        if !body.is_empty() {
            self.metrics.total_data_bytes_received += body.len() as u64;
            self.events.push_back(ResultEvent::Chunk(body));
        }
    }

    /// The status so far
    pub fn status(&self) -> &QueryStatus {
        &self.status
    }

    /// The metrics of the response stream
    pub fn metrics(&self) -> &QueryExecutionMetrics {
        &self.metrics
    }

    /// Give the result up: abort the requests that run and return the one that cancels the query at the server
    pub fn into_cancel_request(self, auth: &Headers) -> HttpRequest {
        self.client.cancel_query(&self.query_id, auth)
    }
}

/// The body of a response, the one that stayed with the host if there is one
fn body_of(host_body: Option<HostBytes>, body: Vec<u8>) -> Body {
    match host_body {
        Some(bytes) => Body::Host(bytes),
        None => Body::Bytes(body),
    }
}
