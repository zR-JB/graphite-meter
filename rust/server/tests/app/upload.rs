//! Tests uploads into their aggregate and checkpoints.

use super::*;
use futures_util::stream;
use http_body::Frame;
use http_body_util::StreamBody;

async fn checkpoint(app: &App, id: &str) -> Response<Body> {
    send(
        app,
        Endpoint::H2,
        empty(request("POST", &format!("/upload/checkpoint?id={id}"))),
    )
    .await
}

#[tokio::test]
async fn an_upload_counts_every_byte_into_its_aggregate_and_answers_its_own_total() {
    let app = app(&ALL_LISTENERS);
    let id = mint(&app).await;
    let unread = checkpoint(&app, &id).await;
    assert_eq!(
        header(&unread, "graphite-meter-refusal"),
        Some("invalid"),
        "a checkpoint creates nothing"
    );
    let upload = |chunks: &'static [&'static [u8]]| {
        let frames = chunks
            .iter()
            .map(|chunk| Ok::<_, Infallible>(Frame::data(Bytes::from_static(chunk))));
        request("POST", &format!("/upload?id={id}"))
            .body(StreamBody::new(stream::iter(frames)))
            .unwrap()
    };
    let response = send(&app, Endpoint::H1, upload(&[b"abc", b"", b"defgh"])).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(header(&response, "cache-control"), Some("no-store"));
    assert_eq!(text(response).await, r#"{"bytes":8}"#);
    let response = send(&app, Endpoint::Quic, upload(&[b"12"])).await;
    assert_eq!(
        text(response).await,
        r#"{"bytes":2}"#,
        "a reply counts its own bytes"
    );
    let response = checkpoint(&app, &id).await;
    assert_eq!(header(&response, "cache-control"), Some("no-store"));
    let counters = json(response).await;
    assert_eq!(counters["bytes"], 10, "lanes of one ID feed one aggregate");
    assert!(
        counters.as_object().unwrap().len() == 2 && counters["nanos"].is_u64(),
        "{counters}"
    );
    assert_eq!(active(&app).await, 0);
}

#[tokio::test]
async fn an_upload_whose_data_never_pauses_still_sees_its_lane_end() {
    let shutdown = CancellationToken::new();
    let app = App::new(config(&[]), shutdown.clone()).unwrap();
    let id = mint(&app).await;
    shutdown.cancel();
    let ready = stream::iter(
        (0..10_000).map(|_| Ok::<_, Infallible>(Frame::data(Bytes::from_static(b"x")))),
    );
    let upload = request("POST", &format!("/upload?id={id}"))
        .body(StreamBody::new(ready))
        .unwrap();
    assert!(matches!(
        outcome(&app, Endpoint::H1, "192.0.2.1", upload).await,
        Outcome::Abort
    ));
    let counters = json(checkpoint(&app, &id).await).await;
    let counted = counters["bytes"].as_u64().unwrap();
    assert!(
        (1..10_000).contains(&counted),
        "shutdown interrupts a busy upload after {counted} bytes"
    );
}

fn leased(method: &str, path: &str, token: &str) -> Builder {
    request(method, path).header("graphite-meter-lease", token)
}

#[tokio::test]
async fn an_upload_follows_its_lease_to_any_origin_and_address() {
    let app = app(&ALL_LISTENERS);
    let body = json!({"measurements": 4, "sessions": 0, "uploads": 1});
    let lease = take_lease(&app, body).await;
    let (token, id) = (&lease.token, &lease.uploads[0]);
    // The transfer origin reaches the server over another address than the discovery origin.
    let path = format!("/upload?id={id}");
    let posted = leased("POST", &path, token).body(Full::new(Bytes::from_static(b"abc")));
    let posted = send_from(&app, Endpoint::Quic, "198.51.100.1", posted.unwrap()).await;
    assert_eq!(text(posted).await, r#"{"bytes":3}"#);
    let checkpoint = format!("/upload/checkpoint?id={id}");
    let read = send(
        &app,
        Endpoint::H1,
        empty(leased("POST", &checkpoint, token)),
    )
    .await;
    assert_eq!(json(read).await["bytes"], 3);
    for (peer, unleased) in [("192.0.2.1", &checkpoint), ("198.51.100.1", &path)] {
        let refused = send_from(&app, Endpoint::H1, peer, empty(request("POST", unleased))).await;
        assert_eq!(
            header(&refused, "graphite-meter-refusal"),
            Some("owner-mismatch"),
            "{peer} without the lease"
        );
    }
    let feed = format!("/upload/progress?id={id}");
    let finished = send_from(
        &app,
        Endpoint::H1,
        "2001:db8::1",
        empty(leased("DELETE", &feed, token)),
    )
    .await;
    assert_eq!(finished.status(), StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn a_lease_admits_its_grant_then_charges_its_client_and_ends_on_delete() {
    let app = app(&[
        ALL_LISTENERS.as_slice(),
        &[
            ("GM_MAX_ACTIVE_MEASUREMENTS", "4"),
            ("GM_MAX_ACTIVE_MEASUREMENTS_PER_CLIENT", "3"),
            ("GM_MAX_ACTIVE_SESSIONS", "4"),
            ("GM_MAX_SESSIONS_PER_CLIENT", "3"),
        ],
    ]
    .concat());
    let ask = |peer: &'static str, measurements: u32| {
        let body = json!({"measurements": measurements, "sessions": 0});
        send_from(
            &app,
            Endpoint::H1,
            peer,
            document(request("POST", "/lease"), body),
        )
    };
    let clamped = granted(ask("203.0.113.9", 9).await).await;
    assert_eq!(clamped.measurements, 3, "a client's share at most");
    end_lease(&app, &clamped.token).await;
    assert_eq!(active(&app).await, 0, "an ended lease holds nothing");
    let lease = granted(ask("192.0.2.1", 2).await).await;
    let token = lease.token;
    assert_eq!(active(&app).await, 2, "held before anything is measured");
    let download = || leased("GET", "/download?bytes=100000", &token);
    let mut held = Vec::new();
    for _ in 0..3 {
        let admitted = send(&app, Endpoint::H2, empty(download())).await;
        assert_eq!(admitted.status(), StatusCode::OK);
        held.push(admitted);
    }
    assert_eq!(
        active(&app).await,
        3,
        "the third past the grant, from the client's share"
    );
    let limited = send(&app, Endpoint::H2, empty(download())).await;
    assert_eq!(
        header(&limited, "graphite-meter-refusal"),
        Some("client-limit")
    );
    let busy = ask("192.0.2.2", 2).await;
    assert_eq!(busy.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        header(&busy, "graphite-meter-refusal"),
        Some("server-capacity")
    );
    assert_eq!(header(&busy, "retry-after"), Some("1"));
    assert_eq!(active(&app).await, 3, "a refused lease holds nothing");
    drop(held);
    let other = granted(ask("192.0.2.2", 2).await).await;
    let resize = |body| {
        send(
            &app,
            Endpoint::H1,
            document(leased("POST", "/lease", &token), body),
        )
    };
    let refused = resize(json!({"measurements": 3, "sessions": 0})).await;
    assert_eq!(
        header(&refused, "graphite-meter-refusal"),
        Some("server-capacity")
    );
    assert_eq!(
        active(&app).await,
        4,
        "a refused raise keeps what the lease held"
    );
    end_lease(&app, &other.token).await;
    let resized = resize(json!({"measurements": 1, "sessions": 0, "uploads": 2})).await;
    let resized = granted(resized).await;
    assert_eq!(resized.token, token);
    assert_eq!(resized.uploads.len(), 2);
    assert_eq!(active(&app).await, 1);
    end_lease(&app, &token).await;
    let mut stale = Vec::new();
    for token in [token.as_str(), "gml_unknown"] {
        let served = send(
            &app,
            Endpoint::H2,
            empty(leased("GET", "/download?bytes=100000", token)),
        )
        .await;
        assert_eq!(served.status(), StatusCode::OK, "served as without a lease");
        stale.push(served);
    }
    assert_eq!(active(&app).await, 2, "charged to the client's share");
    drop(stale);
    assert_eq!(active(&app).await, 0);
}

#[tokio::test]
async fn work_on_a_lease_holds_the_clients_share_until_it_ends_also_past_the_lease() {
    let app = app(&[
        ALL_LISTENERS.as_slice(),
        &[
            ("GM_MAX_ACTIVE_MEASUREMENTS_PER_CLIENT", "2"),
            ("GM_MAX_SESSIONS_PER_CLIENT", "1"),
        ],
    ]
    .concat());
    let body = json!({"measurements": 2, "sessions": 1});
    let lease = take_lease(&app, body).await;
    let token = &lease.token;
    let mut held = Vec::new();
    for _ in 0..2 {
        let download = leased("GET", "/download?bytes=100000", token);
        held.push(send(&app, Endpoint::H2, empty(download)).await);
    }
    let unleased = send(
        &app,
        Endpoint::H2,
        empty(request("GET", "/download?bytes=1")),
    )
    .await;
    assert_eq!(
        header(&unleased, "graphite-meter-refusal"),
        Some("client-limit")
    );
    end_lease(&app, token).await;
    assert_eq!(active(&app).await, 2, "both downloads still run");
    drop(held);
    assert_eq!(active(&app).await, 0);
}

#[tokio::test]
async fn uploads_under_every_lease_a_client_takes_share_its_upload_ids() {
    let app = app(&ALL_LISTENERS);
    for number in 1..=33 {
        let body = json!({"measurements": 1, "sessions": 0, "uploads": 1});
        let lease = take_lease(&app, body).await;
        let path = format!("/upload?id={}", lease.uploads[0]);
        let upload = leased("POST", &path, &lease.token)
            .body(Full::new(Bytes::from_static(b"a")))
            .unwrap();
        let answer = send_from(&app, Endpoint::Quic, "198.51.100.1", upload).await;
        if number <= 32 {
            assert_eq!(answer.status(), StatusCode::OK, "upload {number}");
        } else {
            assert_eq!(
                header(&answer, "graphite-meter-refusal"),
                Some("client-limit")
            );
        }
        end_lease(&app, &lease.token).await;
    }
}

#[tokio::test]
async fn a_lease_admits_its_sessions_from_its_url_and_past_them_charges_the_client() {
    let app = app(&[
        ALL_LISTENERS.as_slice(),
        &[("GM_MAX_SESSIONS_PER_CLIENT", "2")],
    ]
    .concat());
    let body = json!({"measurements": 3, "sessions": 1});
    let lease = take_lease(&app, body).await;
    assert_eq!((lease.measurements, lease.sessions), (3, 1));
    let path = format!("/wt/download?lease={}", lease.token);
    let connect = || {
        outcome(
            &app,
            Endpoint::Quic,
            "198.51.100.1",
            empty(request("CONNECT", &path)),
        )
    };
    let (Outcome::WebTransport(_, first, _), Outcome::WebTransport(_, past, _)) =
        (connect().await, connect().await)
    else {
        panic!("its session, then one past it from the client's share");
    };
    assert_eq!(active(&app).await, 4, "three held, one past the grant");
    let Outcome::Response(refused) = connect().await else {
        panic!("a refusal");
    };
    assert_eq!(
        header(&refused, "graphite-meter-refusal"),
        Some("client-limit")
    );
    drop((first, past));
    assert_eq!(active(&app).await, 3);
}
