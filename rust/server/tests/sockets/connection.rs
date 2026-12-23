//! What bounds an HTTP/1 connection: keep-alive idleness, the exchange bound, head limits and connection shares.

use super::*;
use futures_util::FutureExt;
use tokio::time::{Instant, sleep};

/// How long the server takes to close a connection open for `open`, on paused time stepped so no close timer moves it further.
async fn closes_after(client: &mut Client<TcpStream>, open: Duration) -> Duration {
    tokio::time::pause();
    let started = Instant::now();
    tokio::time::advance(open).await;
    tokio::task::yield_now().await;
    std::thread::sleep(Duration::from_millis(1));
    assert!(
        client.answer().now_or_never().is_none(),
        "open after {open:?}"
    );
    for _ in 0..400 {
        tokio::time::advance(Duration::from_millis(50)).await;
        tokio::task::yield_now().await;
        // The close reaches the client's socket in real time.
        std::thread::sleep(Duration::from_millis(1));
        if let Some(answer) = client.answer().now_or_never() {
            assert!(answer.is_none(), "the server closed the connection");
            tokio::time::resume();
            return started.elapsed();
        }
    }
    panic!("still open {:?} after it opened", started.elapsed());
}

/// Sends part of a head after `idle` seconds without traffic, and returns how long the server then took to close.
async fn partial_head_closes_after(
    client: &mut Client<TcpStream>,
    idle: u64,
    open: Duration,
) -> Duration {
    tokio::time::pause();
    sleep(Duration::from_secs(idle)).await;
    tokio::time::resume();
    client.send("GET /probe HTTP/1.1\r\nHost: test\r\n").await;
    sleep(Duration::from_millis(50)).await;
    closes_after(client, open).await
}

#[tokio::test]
async fn keep_alive_idleness_and_request_heads_have_fifteen_seconds() {
    let server = start(&[]).await;
    let (four, fourteen) = (Duration::from_secs(4), Duration::from_secs(14));
    let mut idle = server.connect().await;
    assert_eq!(idle.request("GET /probe", "").await.status, 200);
    let elapsed = closes_after(&mut idle, fourteen).await;
    assert!(
        elapsed < Duration::from_millis(15_100),
        "an idle keep-alive connection: {elapsed:?}"
    );
    let elapsed = partial_head_closes_after(&mut server.connect().await, 10, four).await;
    assert!(
        elapsed < Duration::from_millis(5_100),
        "the first head counts from the connection start: {elapsed:?}"
    );
    let mut later = server.connect().await;
    assert_eq!(later.request("GET /probe", "").await.status, 200);
    let elapsed = partial_head_closes_after(&mut later, 10, fourteen).await;
    assert!(
        elapsed < Duration::from_millis(15_100),
        "a later head counts from its first byte: {elapsed:?}"
    );
}

#[tokio::test]
async fn an_unadmitted_reply_the_peer_does_not_read_is_cut_at_the_exchange_bound() {
    const REQUESTS: usize = 40_000;
    let server = start(&[]).await;
    let reply = server.get("/probe").await.body.len();
    // A small window and segment size keep the server's send buffer, which grows by segments, far below the replies.
    let socket = socket2::Socket::new(socket2::Domain::IPV4, socket2::Type::STREAM, None).unwrap();
    socket.set_recv_buffer_size(4096).unwrap();
    socket.set_tcp_mss(536).unwrap();
    socket.set_nonblocking(true).unwrap();
    let socket = tokio::net::TcpSocket::from_std_stream(socket.into());
    let (mut reader, mut writer) = socket.connect(server.address).await.unwrap().into_split();
    let requests = "GET /probe HTTP/1.1\r\nHost: test\r\n\r\n".repeat(REQUESTS);
    let sending = tokio::spawn(async move {
        let _ = writer.write_all(requests.as_bytes()).await;
        std::future::pending::<()>().await;
        writer
    });
    sleep(Duration::from_millis(200)).await;
    tokio::time::pause();
    sleep(Duration::from_secs(16)).await;
    tokio::time::resume();
    let (mut buffer, mut received) = (vec![0; 64 << 10], 0);
    while let Ok(read @ 1..) = reader.read(&mut buffer).await {
        received += read;
    }
    sending.abort();
    assert!(
        received < REQUESTS * reply / 2,
        "the replies were cut with {received} bytes read"
    );
}

#[tokio::test]
async fn a_head_over_thirty_two_kibibytes_is_refused() {
    let server = start(&[]).await;
    let mut client = server.connect().await;
    let field = |bytes| "a".repeat(bytes);
    let head = |bytes| {
        format!(
            "GET /probe HTTP/1.1\r\nHost: test\r\nX-Pad: {}\r\n\r\n",
            field(bytes)
        )
    };
    client.send(&head(30 << 10)).await;
    assert_eq!(client.answer().await.unwrap().status, 200);
    client.send(&head(33 << 10)).await;
    assert_eq!(client.answer().await.unwrap().status, 431);
}

#[tokio::test]
async fn connections_beyond_a_client_share_are_closed_unserved() {
    let server = start(&[("GM_MAX_CONNECTIONS_PER_CLIENT", "2")]).await;
    let mut held = Vec::new();
    for _ in 0..2 {
        let mut client = server.connect().await;
        assert_eq!(client.request("GET /probe", "").await.status, 200);
        held.push(client);
    }
    let mut refused = server.connect().await;
    refused
        .send("GET /probe HTTP/1.1\r\nHost: test\r\n\r\n")
        .await;
    assert!(refused.answer().await.is_none());
    drop(held);
    let served = async {
        loop {
            let mut client = server.connect().await;
            client
                .send("GET /probe HTTP/1.1\r\nHost: test\r\n\r\n")
                .await;
            if client.answer().await.is_some() {
                return;
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(5), served)
        .await
        .expect("closed connections release their shares");
}

#[tokio::test]
async fn discovery_names_the_bound_port_of_a_listener_configured_with_port_zero() {
    let server = start(&[]).await;
    let origin = format!("http://test:{}", server.address.port());
    let mut proxy = server.connect().await;
    let mut document = async |path: &str| -> serde_json::Value {
        let head = "Host: test\r\nX-Forwarded-Proto: http";
        proxy
            .send(&format!("GET {path} HTTP/1.1\r\n{head}\r\n\r\n"))
            .await;
        serde_json::from_slice(&proxy.answer().await.unwrap().body).unwrap()
    };
    let preflight = document("/preflight").await;
    assert_eq!(
        preflight["capabilities"]["throughput"][0]["baseUrl"],
        origin
    );
    let servers = document("/servers").await;
    assert_eq!(servers["servers"][0]["additionalOrigins"][0], origin);
}

#[tokio::test]
async fn a_bulk_upload_accepts_a_short_tail_and_keeps_its_connection() {
    let server = start(&[]).await;
    let id = server.upload_id().await;
    let mut upload = server.connect().await;
    let mut control = server.connect().await;
    let prefix = "x".repeat(1 << 20);
    let size = prefix.len() + 1;
    upload
        .send(&format!(
            "POST /upload?id={id} HTTP/1.1\r\nHost: test\r\nContent-Length: {size}\r\n\r\n"
        ))
        .await;
    upload.send(&prefix).await;
    let checkpoint = format!("POST /upload/checkpoint?id={id}");
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let reply = control.request(&checkpoint, "").await;
            let counters: graphite_meter_proto::upload::Counters =
                serde_json::from_slice(&reply.body).unwrap();
            if counters.bytes() >= prefix.len() as u64 {
                break;
            }
        }
        upload.send("x").await;
        let reply = upload.answer().await.unwrap();
        assert_eq!(reply.status, 200);
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&reply.body).unwrap(),
            serde_json::json!({"bytes": size})
        );
        assert_eq!(upload.request("GET /probe", "").await.status, 200);
    })
    .await
    .expect("the final byte and next request are read");
}

#[tokio::test]
async fn a_feed_the_peer_stops_reading_holds_no_backlog_of_stale_records() {
    let server = start(&[]).await;
    let id = server.upload_id().await;
    let mut client = server.connect().await;
    client.request(&format!("POST /upload?id={id}"), "x").await;
    let socket = tokio::net::TcpSocket::new_v4().unwrap();
    socket.set_recv_buffer_size(16 << 10).unwrap();
    let mut feed = Client::new(socket.connect(server.address).await.unwrap());
    feed.send(&format!(
        "GET /upload/progress?id={id} HTTP/1.1\r\nHost: test\r\n\r\n"
    ))
    .await;
    // 1500 ticks pass while the peer reads nothing.
    for _ in 0..1500 {
        advance_clock(Duration::from_millis(100)).await;
    }
    // What the peer finds waiting once it reads again, without waiting for new records.
    std::thread::sleep(Duration::from_millis(50));
    let (mut buffered, mut chunk) = (Vec::new(), [0; 4096]);
    while let Ok(read @ 1..) = feed.stream.get_ref().try_read(&mut chunk) {
        buffered.extend_from_slice(&chunk[..read]);
        std::thread::sleep(Duration::from_millis(5));
    }
    let records = buffered
        .split(|&byte| byte == b'\n')
        .filter(|line| line.starts_with(b"{"))
        .count();
    assert!(records < 120, "{records} records were waiting");
}

#[tokio::test]
async fn a_download_that_ends_on_the_server_s_clock_leaves_its_connection_for_the_next_request() {
    let server = start(&[]).await;
    let mut client = server.connect().await;
    let started = Instant::now();
    client
        .send(&format!(
            "GET {ENDLESS}&ms=100 HTTP/1.1\r\nHost: test\r\n\r\n"
        ))
        .await;
    let head = client.head().await.unwrap();
    let mut bytes = 0;
    while let Some(chunk) = client.chunk().await {
        bytes += chunk.len();
    }
    let elapsed = started.elapsed();
    assert_eq!(
        (
            head.status,
            head.header("content-length"),
            head.header("transfer-encoding")
        ),
        (200, None, Some("chunked"))
    );
    assert!(
        bytes > 0 && elapsed >= Duration::from_millis(100) && elapsed < Duration::from_secs(2),
        "{bytes} bytes in {elapsed:?}"
    );
    assert_eq!(client.request("GET /probe", "").await.status, 200);
}

#[tokio::test]
async fn a_keep_alive_connection_returns_to_plain_bulk_serving_after_control_requests() {
    let server = start(&[]).await;
    let id = server.upload_id().await;
    let mut client = server.connect().await;
    assert_eq!(client.request("GET /probe", "").await.status, 200);
    assert_eq!(client.request("HEAD /probe", "").await.status, 200);
    client
        .send("HEAD /probe HTTP/1.1\r\nHost: test\r\n\r\n")
        .await;
    client
        .send("GET /download?bytes=131072 HTTP/1.1\r\nHost: test\r\n\r\n")
        .await;
    assert_eq!(client.head().await.unwrap().status, 200);
    let dl = client.answer().await.unwrap();
    assert_eq!((dl.status, dl.body.len()), (200, 131_072));
    let payload = "a".repeat(131_072);
    let ul = client
        .request(&format!("POST /upload?id={id}"), &payload)
        .await;
    assert_eq!(ul.status, 200);
    assert_eq!(client.request("GET /probe", "").await.status, 200);
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn malformed_fast_heads_fall_back_to_hyper() {
    let server = start(&[]).await;
    for field in ["Content-Length : 131072", "Content-Length: +131072"] {
        let mut client = server.connect().await;
        client
            .send(&format!(
                "POST /upload HTTP/1.1\r\nHost: test\r\n{field}\r\n\r\n"
            ))
            .await;
        assert_eq!(client.head().await.unwrap().status, 400, "{field}");
    }
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_refusal_reaches_a_client_still_uploading() {
    let server = start(&[
        ("GM_MAX_ACTIVE_MEASUREMENTS_PER_CLIENT", "1"),
        ("GM_MAX_SESSIONS_PER_CLIENT", "1"),
    ])
    .await;
    let mut client = server.connect().await;
    let lease = client
        .request("POST /lease", r#"{"measurements":1,"sessions":0}"#)
        .await;
    assert_eq!(lease.status, 200);
    let payload = "a".repeat(64 << 10);
    client
        .send(&format!(
            "POST /upload HTTP/1.1\r\nHost: test\r\nContent-Length: 131072\r\n\r\n{payload}"
        ))
        .await;
    let reply = client.answer().await.unwrap();
    assert_eq!(reply.status, 429);
    assert_eq!(reply.header("retry-after"), Some("1"));
    assert_eq!(reply.header("connection"), Some("close"));
    assert!(reply.header("date").is_some());
    let eof = tokio::time::timeout(Duration::from_secs(2), client.stream.read(&mut [0])).await;
    assert_eq!(eof.unwrap().unwrap(), 0);
}

#[tokio::test]
async fn a_body_no_handler_read_is_never_served_as_a_request() {
    let server = start(&[]).await;
    let body = "GET /probe HTTP/1.1\r\nHost: test\r\n\r\n";
    let length = body.len();
    for framing in [
        format!("Content-Length: {length}"),
        "Transfer-Encoding: chunked".into(),
    ] {
        for path in ["/upload?id=none", "/preflight", "/missing"] {
            let mut client = server.connect().await;
            client
                .send(&format!(
                    "POST {path} HTTP/1.1\r\nHost: test\r\n{framing}\r\n\r\n"
                ))
                .await;
            assert!(client.answer().await.unwrap().status >= 400);
            let _ = client.stream.get_mut().write_all(body.as_bytes()).await;
            assert!(client.head().await.is_none(), "{path} {framing}");
        }
    }
}

#[tokio::test]
async fn a_chunked_upload_with_a_bare_line_feed_in_its_framing_is_refused() {
    let server = start(&[]).await;
    let id = server.upload_id().await;
    for body in [
        "1;a\nb\r\nx\r\n0\r\n\r\n",
        "1;a\rb\r\nx\r\n0\r\n\r\n",
        "1\r\nx\r\n0;a\nb\r\n\r\n",
        "1\r\nx\r\n0\r\nTrailer: a\nb: c\r\n\r\n",
        "1\r\nx\r\n0\r\nTrailer: a\rb: c\r\n\r\n",
    ] {
        let mut client = server.connect().await;
        client
            .send(&format!(
                "POST /upload?id={id} HTTP/1.1\r\nHost: test\r\nTransfer-Encoding: chunked\r\n\r\n{body}\
                 GET /probe HTTP/1.1\r\nHost: test\r\n\r\n"
            ))
            .await;
        assert!(client.head().await.is_none(), "{body:?}");
    }
    let mut client = server.connect().await;
    client
        .send(&format!(
            "POST /upload?id={id} HTTP/1.1\r\nHost: test\r\nTransfer-Encoding: chunked\r\n\r\n\
             1;a=b\r\nx\r\n0\r\nTrailer: a\r\n\r\n"
        ))
        .await;
    assert_eq!(client.answer().await.unwrap().status, 200);
    assert_eq!(client.request("GET /probe", "").await.status, 200);
}
