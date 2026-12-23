//! Delayed links, and the optimized-build gate that QUIC downloads outgrow a fixed 2.5 MiB window at 100 ms RTT.

use super::{
    http3::{H3, read, transport},
    *,
};
use bytes::Bytes;
use graphite_meter_net::quic::INITIAL_RECEIVE_WINDOW;
use graphite_meter_testkit::{Bottleneck, Link};
use tokio::{task::JoinSet, time::Instant};

const KIB: usize = 1 << 10;

#[tokio::test]
async fn an_http3_upload_is_not_bound_by_the_floor_window_on_a_delayed_link() {
    let h3 = H3::start(&[]).await;
    let link = Link::udp(h3.server.quic.unwrap(), Duration::from_millis(20), None)
        .await
        .unwrap();
    let connection = h3.connect_via(link.address, transport(None)).await;
    let id = h3.server.upload_id().await;
    let size = 4 * KIB * KIB;
    let granted = connection.quic.stats().frame_rx.max_data;
    let (mut upload, mut answer) = connection.open("POST", &format!("/upload?id={id}")).await;
    upload.send_data(Bytes::from(vec![7; size])).await.unwrap();
    upload.finish().await.unwrap();
    assert_eq!(answer.response().await.unwrap().status(), 200);
    assert_eq!(
        read(&mut answer).await.unwrap(),
        format!(r#"{{"bytes":{size}}}"#).as_bytes()
    );
    let updates = connection.quic.stats().frame_rx.max_data - granted;
    let floor_bound = ((size - 64 * KIB) / (64 * KIB)) as u64;
    assert!(
        updates < floor_bound,
        "{updates} MAX_DATA round trips; each raises a 64 KiB floor window by 64 KiB at most"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_control_reply_beside_downloads_waits_for_no_credit_grant_on_a_slow_link() {
    let h3 = H3::start(&[]).await;
    let bottleneck = Bottleneck {
        bits_per_second: 2_000_000,
        queue: Duration::from_millis(50),
    };
    let link = Link::udp(
        h3.server.quic.unwrap(),
        Duration::from_millis(20),
        Some(bottleneck),
    )
    .await
    .unwrap();
    // A peer that never grows its connection credit past the first window on a path this slow.
    let mut credit = transport(None);
    credit.receive_window(INITIAL_RECEIVE_WINDOW.into());
    let connection = h3.connect_via(link.address, credit).await;
    let mut downloads = JoinSet::new();
    for _ in 0..4 {
        let (answer, mut body) = connection.send("GET", ENDLESS, b"").await;
        assert_eq!(answer.status(), 200);
        downloads.spawn(async move { while let Ok(Some(_)) = body.data().await {} });
    }
    let exhausted = async {
        while connection.quic.stats().udp_rx.bytes < u64::from(INITIAL_RECEIVE_WINDOW) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(10), exhausted)
        .await
        .expect("the downloads use the first window");
    for _ in 0..4 {
        let started = Instant::now();
        connection.json("GET", "/probe").await;
        let took = started.elapsed();
        assert!(
            took < Duration::from_millis(500),
            "a probe beside the downloads took {took:?}"
        );
    }
}
