use graphite_meter_proto::bus::{Ping, Pong};

#[test]
fn bus_messages_pass_the_shared_vectors() {
    let vectors = include_str!("../../../api/wire.testvectors.txt");
    for line in vectors
        .lines()
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
    {
        let [operation, input, expected] = line.split(" | ").collect::<Vec<_>>()[..] else {
            panic!("malformed vector {line:?}");
        };
        let pong = |id: &str, nanos: &str| Pong {
            id: id.parse().unwrap(),
            handling_nanos: nanos.parse().unwrap(),
        };
        let actual = match operation {
            "encode-ping" => {
                let ping = Ping {
                    id: input.parse().unwrap(),
                };
                assert_eq!(
                    ping.write(&mut [0; Ping::MAX_BYTES]),
                    ping.encode().as_bytes(),
                    "{line}"
                );
                Some(ping.encode())
            }
            "encode-pong" => input
                .split_once(',')
                .map(|(id, nanos)| pong(id, nanos).encode()),
            "decode-ping" => Ping::decode(input.as_bytes()).map(|ping| ping.id.to_string()),
            "decode-pong" => Pong::decode(input.as_bytes())
                .map(|pong| format!("{},{}", pong.id, pong.handling_nanos)),
            _ => panic!("unknown operation {operation}"),
        };
        let expected = (expected != "INVALID").then_some(expected);
        assert_eq!(actual.as_deref(), expected, "{line}");
    }
}

#[test]
fn the_longest_probe_fits_and_replies_echo_its_id() {
    assert_eq!(
        Ping { id: u32::MAX }.write(&mut [0; Ping::MAX_BYTES]),
        b"PING,4294967295",
        "the longest probe fits"
    );
    let ping = Ping::decode(b"PING,00042").unwrap();
    assert_eq!(ping.reply(15).encode(), "PONG,42,15");
}
