use graphite_meter_proto::{
    catalog::{CatalogError, Rejected, ServerCatalog, ServerEntry, ServerId},
    discovery::Preflight,
    origin::{BaseUrl, Origin},
};
use serde_json::{Value, json};

fn id(text: &str) -> ServerId {
    ServerId::parse(text).unwrap()
}

fn entry(name: &str, url: &str) -> ServerEntry {
    let url = BaseUrl::parse(url).unwrap();
    ServerEntry {
        id: id(name),
        url,
        name: name.into(),
        location: String::new(),
        additional_origins: Vec::new(),
    }
}

/// Builds a catalog of `self` and Frankfurt, which may also measure on a transfer host.
fn catalog() -> ServerCatalog {
    let mut frankfurt = entry("frankfurt", "https://fra.example.net");
    frankfurt.additional_origins =
        vec![Origin::parse("https://transfer.example.net:8443").unwrap()];
    let mut catalog = ServerCatalog::singleton();
    catalog.servers.push(frankfurt);
    catalog
}

fn received(document: Value) -> Result<(ServerCatalog, Vec<Rejected>), serde_json::Error> {
    let received = ServerCatalog::decode(&serde_json::to_vec(&document).unwrap())?;
    Ok((received.catalog, received.rejected))
}

#[test]
fn a_catalog_encodes_as_the_schema_spells_it_and_decodes_back() {
    let encoded = serde_json::to_value(catalog()).unwrap();
    let frankfurt = json!({
        "id": "frankfurt",
        "url": "https://fra.example.net",
        "name": "frankfurt",
        "additionalOrigins": ["https://transfer.example.net:8443"],
    });
    assert_eq!(encoded["servers"][1], frankfurt);
    assert_eq!(received(encoded).unwrap(), (catalog(), Vec::new()));
}

#[test]
fn a_published_catalog_holds_self_first_and_at_most_32_servers() {
    let mut catalog = catalog();
    catalog.servers.swap(0, 1);
    assert_eq!(catalog.validate(), Err(CatalogError::Servers));
    let mut catalog = ServerCatalog::singleton();
    let others =
        (1..32).map(|index| entry(&format!("s{index}"), &format!("https://s{index}.example")));
    catalog.servers.extend(others);
    assert_eq!(catalog.validate(), Ok(()));
    catalog.servers.push(entry("s32", "https://s32.example"));
    assert_eq!(catalog.validate(), Err(CatalogError::Servers));
    catalog.servers.clear();
    assert_eq!(catalog.validate(), Err(CatalogError::Servers));
}

#[test]
fn a_received_entry_that_stays_invalid_is_left_out_alone() {
    let document = json!({
        "defaultSelection": ["broken", "frankfurt"],
        "servers": [
            {"id": "self", "url": ".", "name": "graphite-meter"},
            {"id": "frankfurt", "url": "https://fra.example.net/", "name": "Frankfurt"},
            {"id": "munich", "url": "https://munich.example/", "additionalOrigins": ["https://transfer.example:8443/"]},
            {"id": "international", "url": "https://München.example"},
            {"id": "broken", "url": "https://user@broken.example", "name": "Broken"},
            {"id": "twin", "url": "https://FRA.example.net"},
            {"id": "many", "url": "https://many.example", "additionalOrigins": vec!["https://x.example"; 33]},
            {"id": "extra", "url": "https://extra.example", "additionalOrigins": ["https://x.example/path"]},
            {"id": "münchen", "url": "https://münchen.example"},
        ],
    });
    let (catalog, rejected) = received(document).unwrap();
    let ids: Vec<_> = catalog
        .servers
        .iter()
        .map(|entry| entry.id.as_str())
        .collect();
    assert_eq!(ids, ["self", "frankfurt", "munich"]);
    let slash_dropped = BaseUrl::parse("https://fra.example.net").unwrap();
    assert_eq!(
        catalog.servers[1].url, slash_dropped,
        "one slash may end it"
    );
    let munich = serde_json::to_value(&catalog.servers[2]).unwrap();
    assert_eq!(
        munich["additionalOrigins"],
        json!(["https://transfer.example:8443"])
    );
    assert_eq!(catalog.default_selection, [id("frankfurt")]);
    let faults: Vec<_> = rejected
        .iter()
        .map(|entry| (entry.id.as_str(), entry.error))
        .collect();
    assert_eq!(
        faults,
        [
            ("international", CatalogError::Origin),
            ("broken", CatalogError::Origin),
            ("twin", CatalogError::Duplicate),
            ("many", CatalogError::AdditionalOrigins),
            ("extra", CatalogError::Origin),
            ("münchen", CatalogError::Identity),
        ]
    );
}

#[test]
fn discovery_may_use_the_entry_host_on_any_port_or_an_exact_additional_origin() {
    let frankfurt = &catalog().servers[1];
    let served = Origin::parse("https://fra.example.net").unwrap();
    let approves = |targets: &[&str]| {
        let target =
            |base| json!({"baseUrl": base, "transport": "fetch-stream", "protocol": "http2"});
        let throughput: Vec<_> = targets.iter().map(target).collect();
        let capabilities = json!({"uploadCheckpoint": true, "maxStageMs": 300_000, "throughput": throughput, "latency": []});
        let document = json!({"server": {"name": ""}, "engineVersion": "", "generation": "g", "capabilities": capabilities, "lease": {"maxMeasurements": 1, "maxSessions": 0}});
        frankfurt.approves(
            &served,
            &Preflight::decode(&serde_json::to_vec(&document).unwrap()).unwrap(),
        )
    };
    assert!(approves(&[
        ".",
        "https://FRA.example.net:7249",
        "http://fra.example.net:7246"
    ]));
    assert!(approves(&["https://transfer.example.net:8443"]));
    assert!(
        !approves(&["https://transfer.example.net"]),
        "additional origins match exactly"
    );
    assert!(!approves(&["https://sub.fra.example.net"]));
    assert!(!approves(&[".", "https://other.example"]));
}
