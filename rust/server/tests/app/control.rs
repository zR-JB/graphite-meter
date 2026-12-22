//! Tests discovery, the probe, downloads, handler limits.

use super::*;
use graphite_meter_proto::{
    catalog::ServerCatalog,
    discovery::{Preflight, Probe},
};
use graphite_meter_server::config::ENGINE_VERSION;

fn golden(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

const GOLDEN: [(&str, &str); 7] = [
    ("GM_TLS_CERT", "/cert.pem"),
    ("GM_TLS_KEY", "/key.pem"),
    ("GM_H1_PUBLIC_ORIGIN", "http://speed.example:7246"),
    ("GM_H3_ADDR", ":7249"),
    ("GM_H3_PUBLIC_ORIGIN", "https://speed.example:7249"),
    ("GM_PUBLIC_ORIGINS", "self"),
    ("GM_SERVER_LOCATION", "fra"),
];

#[tokio::test]
async fn the_preflight_matches_the_golden_document_with_a_fixed_generation() {
    let app = app(&GOLDEN);
    let preflight =
        async |app: &App| send(app, Endpoint::H1, empty(request("GET", "/preflight"))).await;
    let response = preflight(&app).await;
    assert_eq!(header(&response, "content-type"), Some("application/json"));
    assert_eq!(header(&response, "cache-control"), Some("no-store"));
    let document = json(response).await;
    let generation = document["generation"].as_str().unwrap();
    assert!(
        generation.len() == 32
            && generation
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    );
    let mut expected = golden(include_str!("../../../../api/preflight.golden.json"));
    expected["engineVersion"] = ENGINE_VERSION.into();
    expected["generation"] = generation.into();
    assert_eq!(document, expected);
    assert!(Preflight::decode(document.to_string().as_bytes()).is_ok());
    assert_eq!(json(preflight(&app).await).await["generation"], generation);
    let restarted = super::app(&GOLDEN);
    assert_ne!(
        json(preflight(&restarted).await).await["generation"],
        generation
    );
}

#[tokio::test]
async fn a_remapped_listener_is_advertised_where_the_client_reached_it() {
    let first = async |app: &App, host: &str, proxied: bool| {
        let mut request = Request::get("/preflight").header("host", host);
        if proxied {
            request = request.header("x-forwarded-proto", "https");
        }
        let document = json(send(app, Endpoint::H1, empty(request)).await).await;
        document["capabilities"]["throughput"][0]["baseUrl"].clone()
    };
    let plain = &app(&[]);
    for (host, origin) in [
        ("192.0.2.1:8080", "http://192.0.2.1:8080"),
        ("speed.example", "http://speed.example"),
        ("[2001:db8::1]:8080", "http://[2001:db8::1]:8080"),
        ("speed.example:0", "http://speed.example:7246"),
    ] {
        assert_eq!(first(plain, host, false).await, origin);
    }
    assert_eq!(
        first(plain, "speed.example:8443", true).await,
        "http://speed.example:7246"
    );
    let named = &app(&[("GM_H1_PUBLIC_ORIGIN", "http://meter.example:80")]);
    assert_eq!(
        first(named, "192.0.2.1:8080", false).await,
        "http://meter.example"
    );
}

#[tokio::test]
async fn servers_publishes_the_catalog_with_self_approving_its_own_targets() {
    let catalog = r#"{"defaultSelection": ["self", "fra"], "servers": [{"id": "fra", "url": "https://fra.example.net",
        "name": "Frankfurt", "location": "fra", "additionalOrigins": ["https://transfer.example.net:8443"]}]}"#;
    let app = app(&[("GM_SERVER_CATALOG", catalog)]);
    let response = send(&app, Endpoint::H1, empty(request("GET", "/servers"))).await;
    assert_eq!(header(&response, "cache-control"), Some("no-store"));
    let document = json(response).await;
    assert_eq!(
        document,
        golden(include_str!("../../../../api/servers.golden.json"))
    );
    assert!(ServerCatalog::decode(document.to_string().as_bytes()).is_ok());
}

#[tokio::test]
async fn the_probe_reports_the_client_the_transport_and_the_handler_load() {
    let env = [&ALL_LISTENERS[..], &[("GM_TRUSTED_PROXIES", "10.0.0.0/8")]].concat();
    let app = &app(&env);
    let mut held = Vec::new();
    for _ in 0..3 {
        held.push(
            send_from(
                app,
                Endpoint::H2,
                "192.0.2.7",
                empty(request("GET", "/download?bytes=1000")),
            )
            .await,
        );
    }
    let probe = |endpoint, peer| async move {
        let response = send_from(app, endpoint, peer, empty(request("GET", "/probe"))).await;
        json(response).await
    };
    let document = probe(Endpoint::Quic, "::ffff:198.51.100.4").await;
    let mut expected = golden(include_str!("../../../../api/probe.golden.json"));
    expected["engineVersion"] = ENGINE_VERSION.into();
    assert_eq!(document, expected);
    assert!(Probe::decode(document.to_string().as_bytes()).is_ok());
    drop(held);
    for (endpoint, protocol) in [
        (Endpoint::H1, "http/1.1"),
        (Endpoint::H2, "h2"),
        (Endpoint::H3Companion, "http/1.1"),
    ] {
        let document = probe(endpoint, "2001:db8::9").await;
        let expected = json!({"engineVersion": ENGINE_VERSION, "apiVersion": 2, "clientIp": "2001:db8::9",
            "clientIpVersion": 6, "clientIpSource": "socket", "protocolNegotiated": protocol,
            "load": {"active": 0, "max": 256}});
        assert_eq!(document, expected);
    }
    let forwarded = request("GET", "/probe").header("x-real-ip", "198.51.100.8");
    let document = json(send_from(app, Endpoint::H1, "10.1.2.3", empty(forwarded)).await).await;
    assert_eq!(
        (&document["clientIp"], &document["clientIpSource"]),
        (&json!("198.51.100.8"), &json!("forwarded"))
    );
}

#[tokio::test]
async fn full_handler_pools_and_client_shares_name_their_refusal_and_ask_for_a_retry() {
    let limits = [
        ("GM_MAX_ACTIVE_MEASUREMENTS", "2"),
        ("GM_MAX_ACTIVE_MEASUREMENTS_PER_CLIENT", "1"),
        ("GM_MAX_ACTIVE_SESSIONS", "1"),
        ("GM_MAX_SESSIONS_PER_CLIENT", "1"),
        ("GM_TRUSTED_PROXIES", "10.0.0.0/8"),
    ];
    let app = app(&limits);
    let download = |peer| {
        send_from(
            &app,
            Endpoint::H1,
            peer,
            empty(request("GET", "/download?bytes=1")),
        )
    };
    let held = download("192.0.2.1").await;
    let response = download("192.0.2.1").await;
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(
        header(&response, "graphite-meter-refusal"),
        Some("client-limit")
    );
    assert_eq!(header(&response, "retry-after"), Some("1"));
    assert_eq!(header(&response, "access-control-allow-origin"), Some("*"));
    assert_eq!(
        text(response).await,
        "measurement limit for this client reached\n"
    );
    let other = download("192.0.2.2").await;
    assert_eq!(other.status(), StatusCode::OK);
    let response = download("192.0.2.3").await;
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        header(&response, "graphite-meter-refusal"),
        Some("server-capacity")
    );
    assert_eq!(header(&response, "retry-after"), Some("1"));
    let response = download("10.0.0.1").await;
    assert_eq!(
        (response.status(), text(response).await.as_str()),
        (
            StatusCode::BAD_REQUEST,
            "client address unknown: the trusted reverse proxy's X-Real-IP is missing or does not match its \
             X-Forwarded-For; the server log names the fault\n"
        )
    );
    drop((held, other));
    assert_eq!(download("192.0.2.3").await.status(), StatusCode::OK);
}
