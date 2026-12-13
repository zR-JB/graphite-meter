//! The wire rate a payload rate takes at a 1,500 B MTU, as `client/src/engine/measure/overhead.ts` estimates it.
use crate::{
    model::{Direction, StageResult},
    net::ThroughputPath,
    run::prepare::ServerPath,
};
use graphite_meter_proto::{
    discovery::{IpFamily, Protocol, ThroughputTransport},
    lane::DOWNLOAD_DATAGRAM_BYTES,
    origin::Scheme,
};

const MTU: f64 = 1500.0;
/// MAC header, frame check, preamble and the gap between frames.
const ETHERNET: f64 = 38.0;
const RECORD: f64 = 16_384.0;
const UDP: f64 = 8.0;
const IPV6: f64 = 40.0;
const QUIC_PACKET: f64 = MTU - IPV6 - UDP;
const STREAM_FRAME: f64 = 1.0 + 1.0 + 4.0;
const DATAGRAM_FRAME: f64 = 1.0 + 2.0 + 1.0;

pub fn multiplier(path: &ThroughputPath, family: IpFamily, direction: Direction) -> f64 {
    let ip = match family {
        IpFamily::V4 => 20.0,
        IpFamily::V6 => IPV6,
    };
    if path.transport != ThroughputTransport::FetchStream || path.protocol == Protocol::Http3 {
        let cid = match direction {
            Direction::Down => 8.0,
            Direction::Up => 9.0,
        };
        let datagram = path.transport == ThroughputTransport::WebTransportDatagram;
        let frame = if datagram {
            DATAGRAM_FRAME
        } else {
            STREAM_FRAME
        };
        let quic = 1.0 + cid + 2.0 + 16.0 + frame;
        let payload = if datagram && direction == Direction::Down {
            DOWNLOAD_DATAGRAM_BYTES as f64
        } else {
            QUIC_PACKET - quic
        };
        let data = if path.transport == ThroughputTransport::FetchStream {
            1.0 + 5.0 / RECORD
        } else {
            1.0
        };
        return data * (1.0 + (ETHERNET + ip + UDP + quic) / payload);
    }
    let http2 = path.protocol == Protocol::Http2;
    let data = if http2 { 1.0 + 9.0 / RECORD } else { 1.0 };
    let tls = if http2 || path.origin.scheme == Scheme::Https {
        1.0 + 22.0 / RECORD
    } else {
        1.0
    };
    data * tls * (MTU + ETHERNET) / (MTU - ip - 20.0 - 12.0)
}

/// A stage's wire rate in bytes per second; none while a server that measured lacks its path.
pub fn wire_rate(result: &StageResult, servers: &[ServerPath]) -> Option<f64> {
    let mut wire = 0.0;
    for server in &result.servers {
        if server.throughput.mean() <= 0.0 {
            continue;
        }
        let prepared = servers
            .iter()
            .find(|prepared| prepared.id == server.server)?;
        let paths = prepared.path.as_ref().ok()?;
        for &direction in result.stage.directions() {
            if let Some(rate) = server.throughput[direction].and_then(|lane| lane.rate) {
                wire += rate.mean * multiplier(&paths.throughput, paths.ip_family, direction);
            }
        }
    }
    (wire > 0.0).then_some(wire)
}
