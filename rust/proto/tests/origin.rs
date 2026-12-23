use graphite_meter_proto::origin::Origin;

fn canonical(text: &str) -> Option<String> {
    Origin::parse(text).ok().map(|origin| origin.to_string())
}

#[test]
fn origins_compare_and_print_in_canonical_form() {
    for (text, expected) in [
        ("HTTPS://Meter.Example:443", "https://meter.example"),
        ("http://meter.example:80", "http://meter.example"),
        ("https://meter.example:08443", "https://meter.example:8443"),
        ("https://meter.example:0443", "https://meter.example"),
        ("http://meter.example:443", "http://meter.example:443"),
        ("https://meter.example.", "https://meter.example."),
        (
            "https://XN--BCHER-KVA.example",
            "https://xn--bcher-kva.example",
        ),
        ("https://under_score.example", "https://under_score.example"),
        ("https://[2001:DB8:0:0::1]:443", "https://[2001:db8::1]"),
        ("http://[::1]:7246", "http://[::1]:7246"),
    ] {
        assert_eq!(canonical(text).as_deref(), Some(expected), "{text}");
    }
    let origin = Origin::parse("https://Meter.Example:8443").unwrap();
    assert_eq!(
        origin,
        Origin::parse("https://meter.example:08443").unwrap()
    );
}

#[test]
fn origins_refuse_credentials_paths_queries_fragments_and_bad_ports() {
    for text in [
        "",
        ".",
        "https://a/path",
        "https://user@a",
        "https://a\\b",
        "https://a:0",
        "https://a:65536",
        "ftp://a",
        " https://a",
        "https://a\n",
    ] {
        assert_eq!(canonical(text), None, "accepted {text:?}");
    }
    let long = format!("https://{}.example", "a".repeat(2048));
    assert_eq!(canonical(&long), None);
    let longest = format!("https://{}", "a".repeat(2048 - "https://".len()));
    assert!(canonical(&longest).is_some());
}

#[test]
fn urls_split_into_their_origin_and_the_rest() {
    for (url, origin, rest) in [
        (
            "HTTPS://Id.Example:8443/realms/x?a=b",
            "https://id.example:8443",
            "/realms/x?a=b",
        ),
        ("https://id.example", "https://id.example", ""),
    ] {
        let (parsed, tail) = Origin::split(url).unwrap();
        assert_eq!((parsed.to_string().as_str(), tail), (origin, rest), "{url}");
    }
    let long = format!("https://id.example/{}", "a".repeat(2048));
    for url in [
        "https://user@id.example/a",
        "https://id.example#top",
        "https://id.example/realms/é",
        "https://id.example/a b",
        "https://id.example/a\\b",
        &long,
    ] {
        assert!(Origin::split(url).is_err(), "accepted {url:?}");
    }
    assert!(Origin::split(&long[..long.len() - 1]).is_ok());
}
