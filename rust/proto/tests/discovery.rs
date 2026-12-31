use graphite_meter_proto::{
    discovery::{
        Capabilities, ClientIpSource, IpFamily, LatencyTarget, LatencyTransport, LeaseLimits, Load,
        NegotiatedProtocol, Preflight, Probe, Protocol, ServerInfo, ThroughputTarget,
        ThroughputTransport,
    },
    lease::{Lease, LeaseRequest},
    origin::BaseUrl,
    token,
};
use serde::Serialize;
use serde_json::{Value, json};

const PREFLIGHT: &str = include_str!("../../../api/preflight.golden.json");

fn golden(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

/// Encodes `document` as JSON with the member at `pointer` set to `value`, or removed for `None`.
fn edited(document: impl Serialize, pointer: &str, value: Option<Value>) -> Vec<u8> {
    let mut document = serde_json::to_value(document).unwrap();
    let (parent, name) = pointer.rsplit_once('/').unwrap();
    let object = document
        .pointer_mut(parent)
        .unwrap()
        .as_object_mut()
        .unwrap();
    match value {
        Some(value) => object.insert(name.into(), value),
        None => object.remove(name),
    };
    serde_json::to_vec(&document).unwrap()
}

fn preflight_with(pointer: &str, value: Value) -> Result<Preflight, serde_json::Error> {
    Preflight::decode(&edited(preflight(), pointer, Some(value)))
}

fn throughput(
    base_url: &str,
    transport: ThroughputTransport,
    protocol: Protocol,
) -> ThroughputTarget {
    ThroughputTarget {
        base_url: BaseUrl::parse(base_url).unwrap(),
        transport,
        protocol,
    }
}

fn latency(base_url: &str, transport: LatencyTransport) -> LatencyTarget {
    LatencyTarget {
        base_url: BaseUrl::parse(base_url).unwrap(),
        transport,
    }
}

fn preflight() -> Preflight {
    let tls = "https://speed.example:7249";
    Preflight {
        server: ServerInfo {
            name: "graphite-meter".into(),
            location: "fra".into(),
        },
        engine_version: "0.1.0-test".into(),
        api_version: 2,
        generation: "test-generation".into(),
        capabilities: Capabilities {
            upload_checkpoint: true,
            upload_socket: false,
            max_stage_ms: 300_000,
            throughput: vec![
                throughput(
                    "http://speed.example:7246",
                    ThroughputTransport::FetchStream,
                    Protocol::Http1,
                ),
                throughput(tls, ThroughputTransport::FetchStream, Protocol::Http3),
                throughput(tls, ThroughputTransport::WebTransport, Protocol::Http3),
                throughput(
                    tls,
                    ThroughputTransport::WebTransportDatagram,
                    Protocol::Http3,
                ),
                throughput(".", ThroughputTransport::FetchStream, Protocol::Negotiated),
            ],
            latency: vec![
                latency("http://speed.example:7246", LatencyTransport::WebSocket),
                latency(tls, LatencyTransport::WebTransport),
                latency(".", LatencyTransport::WebSocket),
            ],
        },
        lease: LeaseLimits {
            max_measurements: 32,
            max_sessions: 8,
        },
    }
}

fn probe() -> Probe {
    Probe {
        engine_version: Some("0.1.0-test".into()),
        api_version: Some(2),
        client_ip: "198.51.100.4".into(),
        client_ip_version: IpFamily::V4,
        client_ip_source: ClientIpSource::Socket,
        protocol_negotiated: NegotiatedProtocol::Http3,
        load: Some(Load {
            active: 3,
            max: 256,
        }),
    }
}

#[test]
fn a_preflight_encodes_and_decodes_as_its_golden() {
    assert_eq!(
        serde_json::to_value(preflight()).unwrap(),
        golden(PREFLIGHT)
    );
    let decoded = Preflight::decode(PREFLIGHT.as_bytes()).unwrap();
    assert_eq!(decoded, preflight());
    assert_eq!(
        decoded.base_urls().count(),
        8,
        "throughput and latency targets"
    );
}

#[test]
fn a_newer_preflight_keeps_its_known_targets_and_ignores_the_rest() {
    let forward = golden(include_str!("../../../api/preflight.forward.golden.json"));
    let decoded = Preflight::decode(&serde_json::to_vec(&forward["document"]).unwrap()).unwrap();
    assert_eq!(
        decoded.engine_version, "9.0.0",
        "never a compatibility test"
    );
    let targets = json!({"throughput": decoded.capabilities.throughput, "latency": decoded.capabilities.latency});
    assert_eq!(targets, forward["decoded"]);
}

#[test]
fn targets_need_their_transport_and_protocol_and_known_ones_a_valid_origin() {
    for target in [
        json!({"baseUrl": ".", "protocol": "http1"}),
        json!({"baseUrl": ".", "transport": "fetch-stream"}),
        json!({"baseUrl": ".", "transport": "masque-stream"}),
        json!({"baseUrl": "https://user@speed.example", "transport": "fetch-stream", "protocol": "http2"}),
        json!({"baseUrl": "https://speed.example/", "transport": "fetch-stream", "protocol": "http2"}),
        json!({"transport": "fetch-stream", "protocol": "http2"}),
    ] {
        assert!(
            preflight_with("/capabilities/throughput", json!([target])).is_err(),
            "{target}"
        );
    }
    let unknown =
        json!({"baseUrl": "not an origin", "transport": "fetch-stream", "protocol": "http4"});
    let decoded = preflight_with("/capabilities/throughput", json!([unknown])).unwrap();
    assert!(
        decoded.capabilities.throughput.is_empty(),
        "skipped before its origin is checked"
    );
    let untransported = json!({"baseUrl": ".", "protocol": "ignored"});
    assert!(preflight_with("/capabilities/latency", json!([untransported])).is_err());
    let protocol = json!({"baseUrl": ".", "transport": "websocket", "protocol": 3});
    assert!(
        preflight_with("/capabilities/latency", json!([protocol])).is_ok(),
        "latency protocols are not read"
    );
}

#[test]
fn unknown_members_are_ignored_and_repeated_ones_refused() {
    let added = preflight_with(
        "/capabilities/future",
        json!({"nested": [1e300, {"x": null}]}),
    );
    assert_eq!(added.unwrap(), preflight());
    let repeated = PREFLIGHT.replacen(
        r#""generation""#,
        r#""x": {"a": 1, "a": 2}, "generation""#,
        1,
    );
    assert!(Preflight::decode(repeated.as_bytes()).is_err());
}

#[test]
fn a_probe_encodes_and_decodes_as_its_golden() {
    let text = include_str!("../../../api/probe.golden.json");
    assert_eq!(serde_json::to_value(probe()).unwrap(), golden(text));
    assert_eq!(Probe::decode(text.as_bytes()).unwrap(), probe());
    let unloaded = Probe {
        load: None,
        ..probe()
    };
    assert!(!serde_json::to_string(&unloaded).unwrap().contains("load"));
}

#[test]
fn a_lease_asks_for_measurements_and_answers_valid_tokens() {
    let ask = |text: &str| LeaseRequest::decode(text.as_bytes());
    assert_eq!(
        ask(r#"{"measurements":3,"sessions":1}"#).unwrap(),
        LeaseRequest {
            measurements: 3,
            sessions: 1,
            uploads: 0
        }
    );
    for refused in [
        r#"{"measurements":0,"sessions":0}"#,
        r#"{"measurements":1,"sessions":2}"#,
        r#"{"measurements":4,"sessions":0,"uploads":5}"#,
        r#"{"measurements":1}"#,
    ] {
        assert!(ask(refused).is_err(), "{refused}");
    }
    assert!(token::valid("t") && token::valid(&"t".repeat(8192)));
    assert!(!token::valid("") && !token::valid(&"t".repeat(8193)));
    let lease = |token: String, uploads: Vec<String>| {
        let body = json!({"token": token, "measurements": 2, "sessions": 0, "uploads": uploads});
        Lease::decode(&serde_json::to_vec(&body).unwrap())
    };
    assert!(lease("t".into(), vec!["u".repeat(8192)]).is_ok());
    assert!(lease(String::new(), vec![]).is_err());
    assert!(lease("t".into(), vec![String::new()]).is_err());
    assert!(lease("t".into(), vec!["u".into(); 5]).is_err());
}
