//! The deep links of the app, ported from packages/dashql-native/src/deep_link.ts: `dashql://localhost?data=...`
//! (`dashql-dev://` in DashQL Dev, src/edition.rs), and the links of the hosted app that the system hands to it.

use serde_json::{json, Value};

use crate::edition::Edition;

/// The longest value of a link
pub const MAX_DEEP_LINK_DATA_LENGTH: usize = 64 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DeepLinkType {
    Event,
    Workbook,
    Zip,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeepLink {
    pub kind: DeepLinkType,
    pub value: String,
}

impl DeepLink {
    pub fn to_json(&self) -> Value {
        let kind = match self.kind {
            DeepLinkType::Event => "event",
            DeepLinkType::Workbook => "workbook",
            DeepLinkType::Zip => "zip",
        };
        json!({ "type": kind, "value": self.value })
    }
}

/// The link of a URL, None for anything else
pub fn parse_deep_link(link: &str) -> Option<DeepLink> {
    parse_deep_link_of(Edition::current(), link)
}

/// The link of a URL for an edition, which has a scheme of its own
fn parse_deep_link_of(edition: Edition, link: &str) -> Option<DeepLink> {
    if link.len() > MAX_DEEP_LINK_DATA_LENGTH * 3 {
        return None;
    }
    let url = tauri::Url::parse(link).ok()?;
    let host = url.host_str().unwrap_or("");
    let is_dashql_link = url.scheme() == edition.deep_link_scheme() && host == "localhost" && url.port().is_none();
    let is_production_host = matches!(host, "dashql.app" | "stable.dashql.app" | "dev.dashql.app");
    let is_production_link = url.scheme() == "https" && is_production_host && url.port().is_none();
    let is_development_link = url.scheme() == "http" && host == "localhost" && url.port() == Some(9002);
    if (!is_dashql_link && !is_production_link && !is_development_link)
        || !url.username().is_empty()
        || url.password().is_some()
        || (!url.path().is_empty() && url.path() != "/")
        || url.fragment().is_some()
    {
        return None;
    }
    let parameters: Vec<(String, String)> = url.query_pairs().into_owned().collect();
    let [(name, value)] = parameters.as_slice() else { return None };
    // Links of older versions pass hosted workbooks as "session" or "notebook", see legacy_links.ts of the app
    let kind = match name.as_str() {
        "workbook" | "session" | "notebook" => DeepLinkType::Workbook,
        "zip" => DeepLinkType::Zip,
        "data" => DeepLinkType::Event,
        _ => return None,
    };
    if value.is_empty() || value.len() > MAX_DEEP_LINK_DATA_LENGTH {
        return None;
    }
    Some(DeepLink { kind, value: value.clone() })
}

/// The links among the arguments of a launch
pub fn parse_deep_links_from_command_line<'a>(args: impl IntoIterator<Item = &'a str>) -> Vec<DeepLink> {
    args.into_iter().filter_map(parse_deep_link).collect()
}

/// The links until the page takes them: buffered while no page listens, delivered right away when one does
pub struct DeepLinkQueue<F> {
    pending: Vec<DeepLink>,
    receiver: Option<F>,
}

impl<F: Fn(&DeepLink)> Default for DeepLinkQueue<F> {
    fn default() -> Self {
        DeepLinkQueue { pending: Vec::new(), receiver: None }
    }
}

impl<F: Fn(&DeepLink)> DeepLinkQueue<F> {
    pub fn push(&mut self, link: DeepLink) {
        match &self.receiver {
            Some(receiver) => receiver(&link),
            None => self.pending.push(link),
        }
    }

    /// The page listens, returns the links that came before
    pub fn attach(&mut self, receiver: F) -> Vec<DeepLink> {
        self.receiver = Some(receiver);
        std::mem::take(&mut self.pending)
    }

    /// The page is gone, e.g. it reloads
    pub fn detach(&mut self) {
        self.receiver = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::rc::Rc;

    fn link(kind: DeepLinkType, value: &str) -> Option<DeepLink> {
        Some(DeepLink { kind, value: value.into() })
    }

    #[test]
    fn extracts_the_single_event_payload() {
        assert_eq!(
            parse_deep_link("dashql://localhost?data=eyJub3RlYm9vayI6ImFiYyJ9"),
            link(DeepLinkType::Event, "eyJub3RlYm9vayI6ImFiYyJ9")
        );
        assert_eq!(parse_deep_link("dashql://localhost?zip=UEsDBA"), link(DeepLinkType::Zip, "UEsDBA"));
    }

    #[test]
    fn each_edition_has_its_own_scheme() {
        let (regular, dev) = ("dashql://localhost?zip=UEsDBA", "dashql-dev://localhost?zip=UEsDBA");
        assert_eq!(parse_deep_link_of(Edition::Dev, dev), link(DeepLinkType::Zip, "UEsDBA"));
        assert_eq!(parse_deep_link_of(Edition::Dev, regular), None);
        assert_eq!(parse_deep_link_of(Edition::Regular, dev), None);
        assert_eq!(parse_deep_link_of(Edition::Regular, regular), link(DeepLinkType::Zip, "UEsDBA"));
    }

    #[test]
    fn extracts_workbook_payloads_from_supported_links() {
        for url in [
            "dashql://localhost?workbook=https%3A%2F%2Fexample.com%2Fdashql-workbook.json",
            "https://dashql.app/?workbook=https%3A%2F%2Fexample.com%2Fdashql-workbook.json",
            "https://stable.dashql.app/?workbook=https%3A%2F%2Fexample.com%2Fdashql-workbook.json",
            "https://dev.dashql.app/?workbook=https%3A%2F%2Fexample.com%2Fdashql-workbook.json",
            "http://localhost:9002/?workbook=https%3A%2F%2Fexample.com%2Fdashql-workbook.json",
            "dashql://localhost?notebook=https%3A%2F%2Fexample.com%2Fdashql-workbook.json",
            "https://dashql.app/?notebook=https%3A%2F%2Fexample.com%2Fdashql-workbook.json",
            "https://dashql.app/?session=https%3A%2F%2Fexample.com%2Fdashql-workbook.json",
        ] {
            assert_eq!(
                parse_deep_link(url),
                link(DeepLinkType::Workbook, "https://example.com/dashql-workbook.json"),
                "{url}"
            );
        }
    }

    #[test]
    fn rejects_invalid_or_out_of_scope_urls() {
        let long = format!("dashql://localhost?data={}", "a".repeat(MAX_DEEP_LINK_DATA_LENGTH + 1));
        for url in [
            "not a URL",
            "https://localhost?data=abc",
            "https://example.com?data=abc",
            "http://dashql.app?data=abc",
            "http://stable.dashql.app?data=abc",
            "http://dev.dashql.app?data=abc",
            "https://other.dashql.app?data=abc",
            "http://localhost:9003?data=abc",
            "dashql://remote?data=abc",
            "dashql://user@localhost?data=abc",
            "dashql://localhost:443?data=abc",
            "dashql://localhost/path?data=abc",
            "dashql://localhost?other=abc",
            "dashql://localhost?data=abc&data=def",
            "dashql://localhost?data=abc&other=def",
            "dashql://localhost?data=abc#fragment",
            "dashql://localhost?data=",
            &long,
        ] {
            assert_eq!(parse_deep_link(url), None, "{url}");
        }
    }

    #[test]
    fn finds_valid_deep_links_among_application_arguments() {
        let links = parse_deep_links_from_command_line([
            "/Applications/DashQL.app/Contents/MacOS/DashQL",
            "--flag",
            "dashql://localhost?data=first",
            "dashql://remote?data=ignored",
            "dashql://localhost?data=second",
        ]);
        assert_eq!(links.into_iter().map(|l| l.value).collect::<Vec<_>>(), vec!["first", "second"]);
    }

    #[test]
    fn buffers_cold_start_links_and_delivers_later_links_immediately() {
        let received = Rc::new(RefCell::new(Vec::new()));
        let sink = received.clone();
        let mut queue = DeepLinkQueue::default();
        let initial = DeepLink { kind: DeepLinkType::Event, value: "initial".into() };
        queue.push(initial.clone());
        assert_eq!(queue.attach(move |link: &DeepLink| sink.borrow_mut().push(link.clone())), vec![initial]);
        let running = DeepLink { kind: DeepLinkType::Workbook, value: "https://example.com/w.json".into() };
        queue.push(running.clone());
        assert_eq!(*received.borrow(), vec![running]);
    }

    #[test]
    fn resumes_buffering_while_the_page_is_unavailable() {
        let mut queue: DeepLinkQueue<Box<dyn Fn(&DeepLink)>> = DeepLinkQueue::default();
        queue.attach(Box::new(|_: &DeepLink| {}));
        queue.detach();
        let link = DeepLink { kind: DeepLinkType::Event, value: "after-reload".into() };
        queue.push(link.clone());
        assert_eq!(queue.attach(Box::new(|_: &DeepLink| {})), vec![link]);
    }
}
