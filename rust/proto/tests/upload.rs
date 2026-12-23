use graphite_meter_proto::upload::{Counters, Record};
use serde::Deserialize;
use std::assert_matches;

#[derive(Deserialize)]
struct Vector {
    name: String,
    record: serde_json::Value,
    valid: bool,
}

#[test]
fn records_pass_the_shared_vectors() {
    let vectors: Vec<Vector> = serde_json::from_str(include_str!(
        "../../../api/upload-progress.testvectors.json"
    ))
    .unwrap();
    for vector in vectors {
        let decoded = Record::decode(&serde_json::to_vec(&vector.record).unwrap());
        assert_eq!(
            decoded.is_ok(),
            vector.valid,
            "{}: {decoded:?}",
            vector.name
        );
        if let Ok(record) = decoded {
            let line = record.line();
            let json = line.strip_suffix('\n').expect("a newline ends each record");
            assert_eq!(
                Record::decode(json.as_bytes()).ok(),
                Some(record),
                "{}",
                vector.name
            );
        }
    }
}

#[test]
fn refusal_details_reach_the_reader_cleaned() {
    let long = "m".repeat(300);
    let line = serde_json::to_vec(
        &serde_json::json!({"type": "error", "code": "in\u{202e}valid", "message": long}),
    )
    .unwrap();
    let Record::Error { code, message } = Record::decode(&line).unwrap() else {
        panic!("an error record")
    };
    assert_eq!(code, "in valid");
    assert_eq!(message, "m".repeat(255) + "…");
    let line =
        serde_json::to_vec(&serde_json::json!({"type": "error", "code": "c".repeat(70)})).unwrap();
    assert_matches!(Record::decode(&line).unwrap(), Record::Error { code, .. } if code == "c".repeat(63) + "…");
}

#[test]
fn a_regressing_observation_is_stale() {
    let last = Counters::new(100, 1_000);
    assert!(
        Counters::new(100, 1_000).follows(last),
        "equal counters repeat"
    );
    assert!(Counters::new(150, 1_100).follows(last));
    assert!(!Counters::new(99, 2_000).follows(last));
    assert!(
        !Counters::new(200, 999).follows(last),
        "a complete with older time is stale"
    );
}
