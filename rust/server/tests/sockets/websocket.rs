//! Tests the WebSocket bus, its PONGs and the close codes of its endings.

use super::*;
use futures_util::{SinkExt, StreamExt};
use graphite_meter_proto::{bus::Pong, upload::Record};
use tokio::time::Instant;
use tokio_tungstenite::{
    WebSocketStream, client_async,
    tungstenite::{Message, protocol::frame::coding::CloseCode},
};

async fn bus(server: &Running) -> WebSocketStream<TcpStream> {
    let stream = TcpStream::connect(server.address).await.unwrap();
    let (socket, answer) = client_async(format!("ws://{}/ws/ping", server.address), stream)
        .await
        .unwrap();
    assert_eq!(answer.status(), 101);
    socket
}

async fn ping(socket: &mut WebSocketStream<TcpStream>, message: Message) -> u32 {
    socket.send(message).await.unwrap();
    let pong = socket.next().await.unwrap().unwrap();
    Pong::decode(pong.to_text().unwrap().as_bytes()).unwrap().id
}

async fn closed(socket: &mut WebSocketStream<TcpStream>) -> (u16, String) {
    match socket.next().await {
        Some(Ok(Message::Close(Some(frame)))) => (frame.code.into(), frame.reason.to_string()),
        other => panic!("{other:?}"),
    }
}

#[tokio::test]
async fn a_message_over_two_kibibytes_ends_the_bus_with_1009() {
    let server = start(&[]).await;
    let mut socket = bus(&server).await;
    socket.send(Message::text("P".repeat(2049))).await.unwrap();
    assert_eq!(closed(&mut socket).await.0, u16::from(CloseCode::Size));
}

#[tokio::test]
async fn a_quiet_bus_closes_idle_within_the_contract_bound() {
    let server = start(&[]).await;
    let mut socket = bus(&server).await;
    assert_eq!(ping(&mut socket, Message::text("PING,1")).await, 1);
    tokio::time::pause();
    let started = Instant::now();
    assert_eq!(closed(&mut socket).await, (4001, "idle".into()));
    let elapsed = started.elapsed();
    // Paused time may run ahead while the close frame is in flight. The contract allows 30 to 45 s.
    assert!(
        elapsed > Duration::from_secs(29) && elapsed <= Duration::from_secs(45),
        "{elapsed:?}"
    );
}

#[tokio::test]
async fn a_bus_closes_at_the_operation_lifetime() {
    let server = start(&[("GM_MAX_OPERATION_DURATION", "1s")]).await;
    let mut socket = bus(&server).await;
    tokio::time::pause();
    assert_eq!(closed(&mut socket).await, (4002, "lifetime".into()));
}

async fn feed(server: &Running, id: &str) -> WebSocketStream<TcpStream> {
    let stream = TcpStream::connect(server.address).await.unwrap();
    let url = format!("ws://{}/ws/progress?id={id}", server.address);
    let (socket, answer) = client_async(url, stream).await.unwrap();
    assert_eq!(answer.status(), 101);
    socket
}

async fn record(socket: &mut WebSocketStream<TcpStream>) -> Record {
    loop {
        let text = socket.next().await.unwrap().unwrap().into_text().unwrap();
        if !text.is_empty() {
            return Record::decode(text.as_bytes()).unwrap();
        }
    }
}

#[tokio::test]
async fn a_progress_socket_carries_the_feed_from_ready_to_complete_and_a_refusal_alone() {
    let server = start(&[]).await;
    let id = server.upload_id().await;
    let mut socket = feed(&server, &id).await;
    assert_eq!(record(&mut socket).await, Record::Ready);
    let mut client = server.connect().await;
    let answer = client
        .request(&format!("POST /upload?id={id}"), &"x".repeat(500))
        .await;
    assert_eq!(answer.body, br#"{"bytes":500}"#);
    let progressed = loop {
        if let Record::Progress(counters) = record(&mut socket).await {
            break counters;
        }
    };
    assert_eq!(progressed.bytes(), 500);
    let finalized = client
        .request(&format!("DELETE /upload/progress?id={id}"), "")
        .await;
    assert_eq!(finalized.status, 204);
    match record(&mut socket).await {
        Record::Complete(counters) => assert_eq!(counters.bytes(), 500),
        other => panic!("a complete record, not {other:?}"),
    }
    assert_eq!(closed(&mut socket).await.0, u16::from(CloseCode::Normal));

    let mut refused = feed(&server, "forged").await;
    assert!(matches!(record(&mut refused).await, Record::Error { code, .. } if code == "invalid"));
}

fn frame(first: u8, payload: &[u8]) -> Vec<u8> {
    let mut frame = vec![first];
    match payload.len() {
        length @ 0..126 => frame.push(0x80 | length as u8),
        length @ 126..0x1_0000 => {
            frame.push(0x80 | 126);
            frame.extend_from_slice(&(length as u16).to_be_bytes());
        }
        length => {
            frame.push(0x80 | 127);
            frame.extend_from_slice(&(length as u64).to_be_bytes());
        }
    }
    let mask = [0x73, 0x17, 0xab, 0x90];
    frame.extend_from_slice(&mask);
    frame.extend(payload.iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
    frame
}

#[tokio::test]
async fn an_upload_socket_counts_payload_alone_and_closes_with_its_upload() {
    let server = start(&[("GM_UPLOAD_SOCKET", "true")]).await;
    let id = server.upload_id().await;
    let mut client = server.connect().await;
    let open = async || {
        let stream = TcpStream::connect(server.address).await.unwrap();
        let url = format!("ws://{}/ws/upload?id={id}", server.address);
        client_async(url, stream).await.unwrap().0.into_inner()
    };
    let (mut stream, mut lingering) = (open().await, open().await);
    lingering.write_all(&frame(0x82, &[7])).await.unwrap();
    lingering.write_all(&frame(0x89, b"ready")).await.unwrap();
    let mut pong = [0; 7];
    lingering.read_exact(&mut pong).await.unwrap();
    assert_eq!(&pong, b"\x8a\x05ready");
    let wire = [
        frame(0x02, &[1; 5]),
        frame(0x89, b"ping"),
        frame(0x00, &[2; 300]),
        frame(0x00, &[]),
        frame(0x80, &[3; 300_000]),
        frame(0x88, &1000u16.to_be_bytes()),
    ]
    .concat();
    for part in wire.chunks(70_001) {
        stream.write_all(part).await.unwrap();
        tokio::task::yield_now().await;
    }
    let mut closing = Vec::new();
    stream.read_to_end(&mut closing).await.unwrap();
    assert_eq!(closing, b"\x8a\x04ping\x88\x02\x03\xe8");

    for (bad, expected) in [
        (vec![0x82, 1, 7], 1002u16),
        (frame(0x80, &[1]), 1002),
        (frame(0x09, b"ping"), 1002),
        (frame(0x89, &[0; 126]), 1002),
        (frame(0x81, b"text"), 1003),
        (vec![0x82, 0xfe, 0, 1, 1, 2, 3, 4], 1002),
        (vec![0x82, 0xff, 0, 0, 0, 0, 0, 16, 0, 1, 0, 0, 0, 0], 1009),
        ([frame(2, &[]), frame(0x82, &[1])].concat(), 1002),
    ] {
        let mut rejected = open().await;
        rejected.write_all(&bad).await.unwrap();
        let mut close = [0; 4];
        rejected.read_exact(&mut close).await.unwrap();
        assert_eq!(&close[..2], &[0x88, 2]);
        assert_eq!(
            u16::from_be_bytes([close[2], close[3]]),
            expected,
            "{bad:?}"
        );
    }

    let mut flooding = open().await;
    let flood = tokio::spawn(async move {
        let empty = frame(0x82, &[]).repeat(10_000);
        while flooding.write_all(&empty).await.is_ok() {}
    });
    tokio::task::yield_now().await;
    client
        .request(&format!("DELETE /upload/progress?id={id}"), "")
        .await;
    let mut rest = Vec::new();
    lingering.read_to_end(&mut rest).await.unwrap();
    assert!(rest.is_empty(), "finalizing cuts a socket still open");
    tokio::time::timeout(Duration::from_secs(1), flood)
        .await
        .unwrap()
        .unwrap();
    let counters = client
        .request(&format!("POST /upload/checkpoint?id={id}"), "")
        .await;
    let body = String::from_utf8(counters.body).unwrap();
    assert!(body.starts_with(r#"{"bytes":300306,"#), "{body}");
}
