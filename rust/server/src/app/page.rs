//! The browser app on the listeners that serve it, its documents under the page's content security policy.

use super::{App, Endpoint, finalize::harden, response};
use crate::{peer::Peer, transport::body::Body};
use graphite_meter_proto::{
    discovery::Preflight,
    origin::{BaseUrl, Host, Origin},
};
use http::{HeaderValue, Method, Request, Response, StatusCode, header};
use std::{
    collections::HashSet,
    net::{IpAddr, Ipv4Addr},
};

impl App {
    pub(super) fn page<B>(
        &self,
        request: &Request<B>,
        endpoint: Endpoint,
        peer: &Peer,
    ) -> Response<Body> {
        let head = request.method() == Method::HEAD;
        let mut response = match self.assets.get(request.uri().path(), request.headers()) {
            _ if request.method() != Method::GET && !head => {
                response::method_not_allowed("GET, HEAD")
            }
            Some(served) => {
                let mut response = Response::new(Body::full(served.bytes));
                *response.status_mut() = served.status;
                *response.headers_mut() = served.headers;
                response
            }
            None => response::status(StatusCode::NOT_FOUND),
        };
        let length = http_body::Body::size_hint(response.body())
            .exact()
            .unwrap_or_default();
        let status = response.status();
        let headers = response.headers_mut();
        if status != StatusCode::NOT_MODIFIED {
            headers.insert(header::CONTENT_LENGTH, HeaderValue::from(length));
        }
        // Unauthenticated public assets (login fonts) and error responses must not disclose the catalog's connect-src.
        let private_catalog = self.auth.enabled() && peer.auth().is_none();
        let error_page = !status.is_success() && status != StatusCode::NOT_MODIFIED;
        let policy = if private_catalog || error_page {
            HeaderValue::from_static("default-src 'none'; frame-ancestors 'none'")
        } else {
            // Every served app response carries the policy: a worker runs under its own script's, not the page's.
            let policy = self.assets.policy(&self.connect_sources(
                &self.preflight(request, endpoint),
                secure(request, endpoint, peer),
            ));
            HeaderValue::from_str(&policy).expect("policies hold ASCII origins")
        };
        headers.insert(header::CONTENT_SECURITY_POLICY, policy);
        // Prevent shared proxies/CDNs from caching gated assets served to signed-in users.
        if self.auth.enabled()
            && peer.auth().is_some()
            && let Some(cache) = headers
                .get(header::CACHE_CONTROL)
                .and_then(|value| value.to_str().ok())
            && let Some(rest) = cache.strip_prefix("public")
            && let Ok(value) = HeaderValue::from_str(&format!("private{rest}"))
        {
            headers.insert(header::CACHE_CONTROL, value);
        }
        headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
        harden(headers, false);
        if head {
            *response.body_mut() = Body::empty();
        }
        response
    }

    /// Catalog servers and this host's targets, less IPv6 literals and, on an HTTPS page, mixed content.
    fn connect_sources(&self, preflight: &Preflight, secure: bool) -> Vec<String> {
        let mut sources = Vec::new();
        for server in &self.config.catalog.servers {
            let BaseUrl::Origin(origin) = &server.url else {
                continue;
            };
            if !matches!(origin.host, Host::Ip(IpAddr::V6(_))) {
                let host = &origin.host;
                sources.extend(
                    ["http", "https", "ws", "wss"].map(|scheme| format!("{scheme}://{host}:*")),
                );
            }
            sources.extend(server.additional_origins.iter().flat_map(with_socket));
        }
        for target in &preflight.capabilities.throughput {
            if let BaseUrl::Origin(origin) = &target.base_url {
                sources.push(origin.to_string());
            }
        }
        for target in &preflight.capabilities.latency {
            if let BaseUrl::Origin(origin) = &target.base_url {
                sources.extend(with_socket(origin));
            }
        }
        let mut seen = HashSet::new();
        sources.retain(|source| {
            !source.contains("://[") && !(secure && mixed(source)) && seen.insert(source.clone())
        });
        sources
    }
}

/// Whether the browser loaded the page over HTTPS: on the TLS listener, or through a trusted proxy that says so.
fn secure<B>(request: &Request<B>, endpoint: Endpoint, peer: &Peer) -> bool {
    endpoint == Endpoint::H1Tls || peer.forwarded_tls(request.headers())
}

/// A clear-text source, which browsers block from an HTTPS page as mixed content unless its host is loopback.
fn mixed(source: &str) -> bool {
    let (scheme, rest) = source.split_once("://").unwrap_or_default();
    let host = rest
        .split(':')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let loopback = host == "localhost"
        || host.ends_with(".localhost")
        || host.parse::<Ipv4Addr>().is_ok_and(|ip| ip.is_loopback());
    matches!(scheme, "http" | "ws") && !loopback
}

fn with_socket(origin: &Origin) -> [String; 2] {
    let origin = origin.to_string();
    let socket = origin.replacen("http", "ws", 1);
    [origin, socket]
}

#[cfg(test)]
mod tests {
    #[test]
    fn clear_text_sources_off_loopback_are_mixed_content() {
        for source in [
            "http://meter.example:*",
            "ws://meter.example:7246",
            "http://localhost.example",
        ] {
            assert!(super::mixed(source), "{source}");
        }
        for source in [
            "https://meter.example:*",
            "wss://meter.example:*",
            "http://127.0.0.1:7246",
            "ws://Localhost:7246",
            "http://app.localhost",
        ] {
            assert!(!super::mixed(source), "{source}");
        }
    }
}
