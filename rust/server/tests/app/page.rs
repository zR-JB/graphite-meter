//! Tests the browser app on UI listeners, embedded files, index meta tags, the browser's notice and the page policy.

use super::{
    auth::{auth_app, operator, public, signed, tls},
    *,
};
use aws_lc_rs::digest::{SHA256, digest};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use graphite_meter_legal::Notices;
use graphite_meter_server::assets::{Asset, Assets};
use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

const INDEX: &str = "<html><head><style>html{background:#131518}</style><script>let theme='dark';</script></head>\
                     <body></body></html>";

const fn asset(path: &'static str, content_type: &'static str, bytes: &'static [u8]) -> Asset {
    Asset {
        path,
        content_type,
        bytes,
    }
}

const SCRIPT: &str = "text/javascript; charset=utf-8";

static FILES: &[Asset] = &[
    asset("index.html", "text/html; charset=utf-8", INDEX.as_bytes()),
    asset("assets/app-1a2b.js", SCRIPT, b"export {};"),
    asset("assets/app-1a2b.js.br", SCRIPT, b"brotli"),
    asset("assets/app-1a2b.js.gz", SCRIPT, b"gzip"),
    asset(
        "fonts/ibm-plex-sans-var-latin1.woff2",
        "font/woff2",
        b"wOF2",
    ),
    asset("favicon.svg", "image/svg+xml", b"<svg/>"),
];

const REPORT: &str = "project\nrust crates\nbrowser notice\n";

fn gzip_member(plain: &[u8]) -> Vec<u8> {
    let raw = miniz_oxide::deflate::compress_to_vec(plain, 9);
    let mut out = Vec::with_capacity(10 + raw.len() + 8);
    out.extend_from_slice(&[0x1f, 0x8b, 0x08, 0x00, 0, 0, 0, 0, 0x02, 0xff]);
    out.extend_from_slice(&raw);
    out.extend_from_slice(&graphite_meter_legal::crc32(plain).to_le_bytes());
    out.extend_from_slice(&(plain.len() as u32).to_le_bytes());
    out
}

static NOTICES: LazyLock<Notices> = LazyLock::new(|| {
    let browser_len = "browser notice\n".len();
    let prefix_len = REPORT.len() - browser_len;
    let mut compressed = gzip_member(&REPORT.as_bytes()[..prefix_len]);
    let browser_gz_offset = compressed.len();
    compressed.extend_from_slice(&gzip_member(&REPORT.as_bytes()[prefix_len..]));
    Notices::new(
        Some((compressed.leak(), REPORT.len())),
        Some((browser_gz_offset, browser_len)),
        "",
    )
});

fn served(env: &[(&str, &str)]) -> App {
    app(env).with_assets(FILES, &NOTICES)
}

async fn get(app: &App, method: &str, path: &str, headers: &[(&str, &str)]) -> Response<Body> {
    let request = headers
        .iter()
        .fold(request(method, path), |request, (name, value)| {
            request.header(*name, *value)
        });
    send(app, Endpoint::H1, empty(request)).await
}

fn sha256(text: &str) -> String {
    STANDARD.encode(digest(&SHA256, text.as_bytes()))
}

#[tokio::test]
async fn the_index_carries_the_server_meta_tags_under_the_page_policy() {
    let app = served(&[("GM_RESULT_HISTORY_DEFAULT", "true")]);
    let response = send(&app, Endpoint::H1, empty(request("GET", "/"))).await;
    assert_eq!(response.status(), StatusCode::OK);
    for (name, value) in [
        ("content-type", "text/html; charset=utf-8"),
        ("cache-control", "no-store"),
        ("x-frame-options", "DENY"),
        ("x-content-type-options", "nosniff"),
        ("referrer-policy", "same-origin"),
    ] {
        assert_eq!(header(&response, name), Some(value), "{name}");
    }
    let policy = header(&response, "content-security-policy")
        .unwrap()
        .to_owned();
    let (script, style) = (
        sha256("let theme='dark';"),
        sha256("html{background:#131518}"),
    );
    let expected = format!(
        "default-src 'self'; script-src 'self' 'sha256-{script}'; style-src 'self' 'sha256-{style}'; \
         img-src 'self'; font-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'none'; \
         form-action 'self'; frame-ancestors 'none'; connect-src 'self' http://speed.example:7246 \
         ws://speed.example:7246"
    );
    assert_eq!(policy, expected);
    let meta = "<meta name=\"graphite-meter-result-history-default\" content=\"true\"></head>";
    assert_eq!(text(response).await, INDEX.replace("</head>", meta));
    let off = served(&[]);
    let index = text(send(&off, Endpoint::H1, empty(request("GET", "/"))).await).await;
    assert!(index.contains(
        "<meta name=\"graphite-meter-result-history-default\" content=\"false\"></head>"
    ));
    assert!(!index.contains("graphite-meter-auth"));
}

#[tokio::test]
async fn login_fonts_hide_the_catalog_and_signed_in_assets_are_private() {
    let catalog = r#"["https://secret-peer.internal"]"#;
    let app = auth_app(&[("GM_SERVER_CATALOG", catalog)]).with_assets(FILES, &NOTICES);
    let font = public("GET", "/fonts/ibm-plex-sans-var-latin1.woff2");
    let font = tls(&app, empty(font)).await;
    assert_eq!(font.status(), StatusCode::OK);
    assert_eq!(
        header(&font, "content-security-policy"),
        Some("default-src 'none'; frame-ancestors 'none'")
    );

    let operator = operator(&app);
    let get = |path| tls(&app, empty(signed("GET", path, &operator)));
    let script = get("/assets/app-1a2b.js").await;
    assert_eq!(script.status(), StatusCode::OK);
    assert_eq!(
        header(&script, "cache-control"),
        Some("private, max-age=31536000, immutable")
    );
    assert!(
        header(&script, "content-security-policy")
            .unwrap()
            .contains("secret-peer.internal")
    );
    let tags = "<meta name=\"graphite-meter-auth\" content=\"enabled\">\
                <meta name=\"graphite-meter-result-history-default\" content=\"false\"></head>";
    assert!(text(get("/").await).await.contains(tags));
}

#[test]
fn a_shell_naming_its_trusted_types_policy_has_the_page_require_it() {
    static SHELL: &[Asset] = &[asset(
        "index.html",
        "text/html; charset=utf-8",
        b"<html><head><meta name=\"graphite-meter-trusted-types\" content=\"graphite-meter\" /></head></html>",
    )];
    let required = "frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types graphite-meter; \
                    connect-src 'self'";
    assert!(
        Assets::new(SHELL, &NOTICES, false, false)
            .policy(&[])
            .ends_with(required)
    );
}

#[tokio::test]
async fn only_exact_embedded_names_are_served_on_ui_listeners() {
    let app = served(&ALL_LISTENERS);
    let get = |endpoint, path| send(&app, endpoint, empty(request("GET", path)));
    let script = get(Endpoint::H1Tls, "/assets/app-1a2b.js").await;
    assert_eq!(
        header(&script, "content-type"),
        Some("text/javascript; charset=utf-8")
    );
    assert_eq!(
        header(&script, "cache-control"),
        Some("public, max-age=31536000, immutable")
    );
    // A worker runs under its own script's policy, so scripts carry the page's.
    assert!(
        header(&script, "content-security-policy")
            .is_some_and(|policy| policy.contains("connect-src"))
    );
    assert_eq!(text(script).await, "export {};");
    let icon = get(Endpoint::H1Tls, "/favicon.svg").await;
    assert_eq!(
        (
            header(&icon, "content-type"),
            header(&icon, "cache-control")
        ),
        (Some("image/svg+xml"), Some("no-cache"))
    );
    for path in [
        "/index.html",
        "/assets",
        "/assets/",
        "/%69ndex.html",
        "//favicon.svg",
        "/assets/../index.html",
        "/assets/app-1a2b.js.br",
    ] {
        let response = get(Endpoint::H1Tls, path).await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND, "{path}");
    }
    for endpoint in [Endpoint::H2, Endpoint::H3Companion, Endpoint::Quic] {
        let response = get(endpoint, "/").await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND, "{endpoint:?}");
        assert_eq!(header(&response, "content-security-policy"), None);
    }
}

/// A client gets the build's brotli or gzip copy it accepts, tagged per encoding, and revalidates by tag.
#[tokio::test]
async fn a_client_gets_the_copy_it_accepts_and_revalidates_by_tag() {
    let app = served(&[]);
    let mut tags = HashMap::new();
    for (accept, body, encoding) in [
        ("", "export {};", None),
        ("gzip, deflate", "gzip", Some("gzip")),
        ("gzip, deflate, br, zstd", "brotli", Some("br")),
        ("br;q=0, gzip;q=0.5", "gzip", Some("gzip")),
        ("identity", "export {};", None),
    ] {
        let response = get(
            &app,
            "GET",
            "/assets/app-1a2b.js",
            &[("accept-encoding", accept)],
        )
        .await;
        assert_eq!(header(&response, "content-encoding"), encoding, "{accept}");
        assert_eq!(header(&response, "vary"), Some("Accept-Encoding"));
        assert_eq!(
            header(&response, "content-type"),
            Some("text/javascript; charset=utf-8")
        );
        assert_eq!(
            header(&response, "content-length"),
            Some(body.len().to_string().as_str())
        );
        let tag = header(&response, "etag").unwrap();
        assert_eq!(tags.entry(encoding).or_insert_with(|| tag.to_owned()), tag);
        assert_eq!(text(response).await, body);
    }
    assert_eq!(tags.values().collect::<HashSet<_>>().len(), 3);
    let gzip = &tags[&Some("gzip")];
    let head = get(
        &app,
        "HEAD",
        "/assets/app-1a2b.js",
        &[("accept-encoding", "br")],
    )
    .await;
    assert_eq!(header(&head, "content-length"), Some("6"));
    let held = format!("\"other\", W/{gzip}");
    let accept = ("accept-encoding", "gzip");
    let unchanged = get(
        &app,
        "GET",
        "/assets/app-1a2b.js",
        &[accept, ("if-none-match", &held)],
    )
    .await;
    assert_eq!(unchanged.status(), StatusCode::NOT_MODIFIED);
    assert_eq!(header(&unchanged, "vary"), Some("Accept-Encoding"));
    for name in ["content-encoding", "content-type", "content-length"] {
        assert_eq!(header(&unchanged, name), None, "{name}");
    }
    assert_eq!(header(&unchanged, "etag"), Some(gzip.as_str()));
    assert_eq!(
        header(&unchanged, "cache-control"),
        Some("public, max-age=31536000, immutable")
    );
    assert_eq!(text(unchanged).await, "");
    let changed = get(
        &app,
        "GET",
        "/favicon.svg",
        &[("if-none-match", "\"other\"")],
    )
    .await;
    assert_eq!(text(changed).await, "<svg/>");
    let font = get(&app, "GET", "/fonts/ibm-plex-sans-var-latin1.woff2", &[]).await;
    assert_eq!(
        header(&font, "cache-control"),
        Some("public, max-age=604800")
    );
    let index = get(&app, "GET", "/", &[("accept-encoding", "br, gzip")]).await;
    for name in ["content-encoding", "vary", "etag"] {
        assert_eq!(header(&index, name), None, "{name}");
    }
    assert!(text(index).await.contains("content=\"false\"></head>"));

    // Browser notices serve precompressed gzip directly with representation-specific ETags and Vary.
    let notice_gz = get(
        &app,
        "GET",
        "/legal/THIRD_PARTY_NOTICES.txt",
        &[("accept-encoding", "gzip")],
    )
    .await;
    assert_eq!(header(&notice_gz, "content-encoding"), Some("gzip"));
    assert_eq!(header(&notice_gz, "vary"), Some("Accept-Encoding"));
    let notice_gz_etag = header(&notice_gz, "etag").unwrap().to_owned();
    let gz_body = notice_gz.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(
        gz_body.as_ref(),
        gzip_member(b"browser notice\n").as_slice()
    );

    let notice_plain = get(&app, "GET", "/legal/THIRD_PARTY_NOTICES.txt", &[]).await;
    assert_eq!(header(&notice_plain, "content-encoding"), None);
    assert_eq!(header(&notice_plain, "vary"), Some("Accept-Encoding"));
    let notice_plain_etag = header(&notice_plain, "etag").unwrap().to_owned();
    assert_ne!(notice_gz_etag, notice_plain_etag);
    assert_eq!(text(notice_plain).await, "browser notice\n");
}

#[tokio::test]
async fn the_page_connects_to_catalog_servers_and_offered_targets() {
    let catalog = r#"{"servers": [
        {"id": "other", "url": "https://other.example", "name": "Other",
         "additionalOrigins": ["https://cdn.other.example:8443"]},
        {"id": "v6", "url": "https://[2001:db8::1]", "name": "V6", "additionalOrigins": ["http://[2001:db8::2]"]}
    ]}"#;
    let env = [
        ("GM_TLS_CERT", "/cert.pem"),
        ("GM_TLS_KEY", "/key.pem"),
        ("GM_H3_ADDR", ":7249"),
        ("GM_PUBLIC_ORIGINS", "self"),
        ("GM_SERVER_CATALOG", catalog),
        ("GM_TRUSTED_PROXIES", "10.0.0.0/8"),
    ];
    let app = served(&env);
    let plain = "connect-src 'self' http://other.example:* https://other.example:* ws://other.example:* \
                 wss://other.example:* https://cdn.other.example:8443 wss://cdn.other.example:8443 \
                 http://speed.example:7246 https://speed.example:7249 ws://speed.example:7246 \
                 wss://speed.example:7249";
    // An HTTPS page cannot use a clear-text source on any host but loopback.
    let secure = "connect-src 'self' https://other.example:* wss://other.example:* https://cdn.other.example:8443 \
                  wss://cdn.other.example:8443 https://speed.example:7249 wss://speed.example:7249";
    let proxied = || {
        let forwarded = request("GET", "/").header("x-real-ip", "198.51.100.8");
        empty(forwarded.header("x-forwarded-proto", "https"))
    };
    for (endpoint, peer, request, expected) in [
        (Endpoint::H1, "192.0.2.1", empty(request("GET", "/")), plain),
        (
            Endpoint::H1Tls,
            "192.0.2.1",
            empty(request("GET", "/")),
            secure,
        ),
        (Endpoint::H1, "10.1.2.3", proxied(), secure),
        (Endpoint::H1, "192.0.2.1", proxied(), plain),
    ] {
        let response = send_from(&app, endpoint, peer, request).await;
        let policy = header(&response, "content-security-policy").unwrap();
        assert_eq!(
            policy.rsplit("; ").next().unwrap(),
            expected,
            "{endpoint:?} from {peer}"
        );
    }
}
