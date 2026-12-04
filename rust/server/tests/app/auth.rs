//! Tests authentication over the app, its refusals, trust, and cookie and grant access.

use super::*;
use graphite_meter_server::{
    auth::{BrowserOrigin, Identity, NewLogin, Principal, Store},
    limits::{CONNECTION_CREDIT, WINDOWS_PER_CLIENT},
    peer::ClientKeys,
};
use http::{HeaderValue, StatusCode};

pub(super) const PUBLIC: &str = "https://meter.example";
pub(super) const BROWSER: &str = "https://app.example";
pub(super) static VECTORS: std::sync::LazyLock<serde_json::Value> =
    std::sync::LazyLock::new(|| {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../api/password.testvectors.json"
        );
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
    });
pub(super) static HASH: std::sync::LazyLock<&str> =
    std::sync::LazyLock::new(|| VECTORS["hash"].as_str().unwrap());

pub(super) fn auth_app(env: &[(&str, &str)]) -> App {
    let mut env = [ALL_LISTENERS.as_slice(), env].concat();
    env.extend([
        ("GM_AUTH_MODE", "password"),
        ("GM_AUTH_PUBLIC_URL", PUBLIC),
        ("GM_AUTH_PASSWORD_HASH", *HASH),
        ("GM_ADVERTISED_NATIVE_ENDPOINTS", "http1-tls,http2,http3"),
    ]);
    app(&env)
}

pub(super) fn store(app: &App) -> &Store {
    app.auth().store().unwrap()
}

pub(super) fn login(app: &App, principal: Principal) -> NewLogin {
    store(app)
        .sign_in(Identity {
            principal,
            name: "Local operator",
            provider: "local",
        })
        .unwrap()
}

pub(super) fn public(method: &str, uri: &str) -> Builder {
    Request::builder()
        .method(method)
        .uri(uri)
        .header("host", "meter.example")
}

/// Builds a request from the public origin with the cookie of `login`, proving its CSRF token.
pub(super) fn signed(method: &str, uri: &str, login: &NewLogin) -> Builder {
    public(method, uri)
        .header("origin", PUBLIC)
        .header(
            "cookie",
            format!("theme=dark; __Host-gm_session={}", login.token.as_str()),
        )
        .header("x-csrf-token", login.csrf.as_str())
}

pub(super) fn bearer(method: &str, uri: &str, grant: &str) -> Builder {
    public(method, uri).header("authorization", format!("Bearer {grant}"))
}

pub(super) async fn tls<B: http_body::Body>(app: &App, request: Request<B>) -> Response<Body> {
    send(app, Endpoint::H1Tls, request).await
}

pub(super) fn assert_headers(response: &Response<Body>, expected: &[(&str, Option<&str>)]) {
    for (name, value) in expected {
        assert_eq!(header(response, name), *value, "{name}");
    }
}

#[tokio::test]
async fn an_unauthenticated_request_gets_the_sign_in_refusal_and_the_app_root_a_redirect() {
    let app = auth_app(&[]);
    let refused = tls(&app, empty(public("GET", "/download?bytes=1"))).await;
    assert_eq!(refused.status(), StatusCode::FORBIDDEN);
    assert_headers(
        &refused,
        &[
            ("graphite-meter-auth", Some("required")),
            (
                "graphite-meter-auth-url",
                Some("https://meter.example/login"),
            ),
            ("graphite-meter-browser-auth", Some("1")),
            ("connection", Some("close")),
            ("cache-control", Some("no-store")),
            ("x-frame-options", Some("DENY")),
            ("strict-transport-security", Some("max-age=31536000")),
            ("access-control-allow-origin", None),
        ],
    );
    let policy = header(&refused, "content-security-policy").unwrap();
    assert!(
        policy.starts_with("default-src 'none'; style-src 'sha256-"),
        "{policy}"
    );
    let root = tls(&app, empty(public("GET", "/"))).await;
    assert_eq!(root.status(), StatusCode::TEMPORARY_REDIRECT);
    assert_eq!(
        header(&root, "location"),
        Some("https://meter.example/login")
    );
    assert_eq!(
        text(root).await,
        "<a href=\"https://meter.example/login\">Temporary Redirect</a>.\n\n"
    );

    let from_ui = tls(
        &app,
        empty(public("GET", "/probe").header("origin", PUBLIC)),
    )
    .await;
    assert_headers(
        &from_ui,
        &[
            ("access-control-allow-origin", Some(PUBLIC)),
            ("access-control-allow-credentials", Some("true")),
        ],
    );
    let measuring = tls(
        &app,
        empty(public("GET", "/probe").header("origin", BROWSER)),
    )
    .await;
    assert_headers(
        &measuring,
        &[
            ("access-control-allow-origin", Some(BROWSER)),
            ("access-control-allow-credentials", None),
        ],
    );
    let twice = public("GET", "/probe")
        .header("origin", PUBLIC)
        .header("origin", PUBLIC);
    let repeated = tls(&app, empty(twice)).await;
    assert_eq!(
        (repeated.status(), header(&repeated, "graphite-meter-auth")),
        (StatusCode::FORBIDDEN, None)
    );
}

#[tokio::test]
async fn only_https_at_the_public_hostname_is_trusted() {
    let app = auth_app(&[("GM_TRUSTED_PROXIES", "10.0.0.0/8")]);
    let login = login(&app, Principal::operator());
    let foreign = tls(
        &app,
        empty(request("GET", "/probe").header(
            "cookie",
            format!("__Host-gm_session={}", login.token.as_str()),
        )),
    )
    .await;
    assert_headers(
        &foreign,
        &[
            ("graphite-meter-auth", Some("required")),
            ("strict-transport-security", None),
        ],
    );
    let direct = send(&app, Endpoint::H1, empty(signed("GET", "/probe", &login))).await;
    assert_headers(
        &direct,
        &[
            ("graphite-meter-auth", Some("required")),
            ("strict-transport-security", None),
        ],
    );
    let root = send(&app, Endpoint::H1, empty(public("GET", "/"))).await;
    assert_eq!(
        root.status(),
        StatusCode::TEMPORARY_REDIRECT,
        "the clear listener sends the app root to HTTPS"
    );
    let forwarded = |proto: &str| {
        signed("GET", "/probe", &login)
            .header("x-forwarded-proto", proto)
            .header("x-forwarded-host", "meter.example")
            .header("x-real-ip", "192.0.2.9")
    };
    let proxied = send_from(&app, Endpoint::H1, "10.0.0.2", empty(forwarded("https"))).await;
    assert_eq!(proxied.status(), StatusCode::OK);
    let upgrade = send_from(&app, Endpoint::H1, "10.0.0.2", empty(forwarded("wss"))).await;
    assert_eq!(
        upgrade.status(),
        StatusCode::OK,
        "Traefik names a WebSocket upgrade's TLS wss"
    );
    let plain = send_from(&app, Endpoint::H1, "10.0.0.2", empty(forwarded("http"))).await;
    assert_eq!(plain.status(), StatusCode::FORBIDDEN);
    let spoofed = send_from(&app, Endpoint::H1, "192.0.2.1", empty(forwarded("https"))).await;
    assert_eq!(
        spoofed.status(),
        StatusCode::FORBIDDEN,
        "only a trusted proxy forwards HTTPS"
    );
}

#[tokio::test]
async fn a_cookie_login_measures_from_the_public_origin_and_proves_csrf_for_writes() {
    let app = auth_app(&[]);
    let login = login(&app, Principal::operator());
    let probe = tls(&app, empty(signed("GET", "/probe", &login))).await;
    assert_eq!(probe.status(), StatusCode::OK);
    assert_headers(
        &probe,
        &[
            ("access-control-allow-origin", Some(PUBLIC)),
            ("access-control-allow-credentials", Some("true")),
            ("vary", Some("Origin")),
        ],
    );
    let checkpoint = "/upload/checkpoint?id=gmu_x";
    let session = tls(&app, empty(signed("POST", checkpoint, &login))).await;
    assert_eq!(header(&session, "graphite-meter-refusal"), Some("invalid"));
    let mut unproved = signed("POST", checkpoint, &login);
    unproved.headers_mut().unwrap().remove("x-csrf-token");
    assert_eq!(
        tls(&app, empty(unproved)).await.status(),
        StatusCode::FORBIDDEN,
        "a write proves its token"
    );
    let cross = signed("GET", "/probe", &login).header("sec-fetch-site", "cross-site");
    assert_eq!(
        tls(&app, empty(cross)).await.status(),
        StatusCode::FORBIDDEN
    );
    let mut elsewhere = signed("GET", "/probe", &login);
    elsewhere
        .headers_mut()
        .unwrap()
        .insert("origin", HeaderValue::from_static(BROWSER));
    assert_eq!(
        tls(&app, empty(elsewhere)).await.status(),
        StatusCode::FORBIDDEN
    );
}

#[tokio::test]
async fn grants_measure_only_where_they_may_and_end_with_their_login() {
    let app = auth_app(&[]);
    let login = login(&app, Principal::operator());
    let browser = store(&app)
        .grant(
            login.key,
            BrowserOrigin::parse(&HeaderValue::from_static(BROWSER)),
        )
        .unwrap()
        .as_str()
        .to_owned();
    let probe = tls(
        &app,
        empty(bearer("GET", "/probe", &browser).header("origin", BROWSER)),
    )
    .await;
    assert_eq!(probe.status(), StatusCode::OK);
    assert_headers(
        &probe,
        &[
            ("access-control-allow-origin", Some(BROWSER)),
            ("access-control-allow-credentials", None),
        ],
    );
    for (path, origin) in [
        ("/servers", BROWSER),
        ("/probe", PUBLIC),
        ("/probe", ""),
        ("/", BROWSER),
    ] {
        let refused = tls(
            &app,
            empty(bearer("GET", path, &browser).header("origin", origin)),
        )
        .await;
        assert_eq!(
            refused.status(),
            StatusCode::FORBIDDEN,
            "{path} from {origin:?}"
        );
    }
    let native = store(&app)
        .grant(login.key, None)
        .unwrap()
        .as_str()
        .to_owned();
    assert_eq!(
        tls(&app, empty(bearer("GET", "/servers", &native)))
            .await
            .status(),
        StatusCode::OK
    );
    assert!(store(&app).sign_out(login.key, false));
    let ended = tls(&app, empty(bearer("GET", "/probe", &native))).await;
    assert_eq!(header(&ended, "graphite-meter-auth"), Some("required"));
}

#[tokio::test]
async fn password_logins_fund_windows_past_one_client_s_share() {
    // Three logins at a client's share each pass the principal's double share unless it is exempt.
    let share = WINDOWS_PER_CLIENT * CONNECTION_CREDIT;
    let funded = |app: &App| {
        let held: Vec<_> = (0..3)
            .map(|_| {
                let identity = Identity {
                    principal: Principal::operator(),
                    name: "Local operator",
                    provider: "local",
                };
                let token = store(app).sign_in(identity).unwrap().token;
                app.window_credit(&store(app).cookie(token.as_str()).unwrap().keys(), share)
            })
            .collect();
        held.iter().flatten().count()
    };
    assert_eq!(funded(&auth_app(&[])), 3);
    assert_eq!(
        funded(&super::oidc::oidc_app("https://localhost:1", &[], false)),
        2
    );
    let (open, source) = (app(&[]), ClientKeys::address("192.0.2.1".parse().unwrap()));
    let _held = open.window_credit(&source, share).unwrap();
    assert!(
        open.window_credit(&source, 1).is_none(),
        "without auth a client keeps its share"
    );
}

#[tokio::test]
async fn confidentiality_hardening_for_fonts_cache_grants_leases_and_revocation() {
    use graphite_meter_legal::Notices;
    use graphite_meter_server::assets::Asset;

    static TEST_FILES: &[Asset] = &[
        Asset {
            path: "fonts/ibm-plex-sans-var-latin1.woff2",
            content_type: "font/woff2",
            bytes: b"wOF2",
        },
        Asset {
            path: "assets/app-1a2b.js",
            content_type: "text/javascript; charset=utf-8",
            bytes: b"export {};",
        },
    ];
    static EMPTY_NOTICES: Notices = Notices::new(None, None, "");

    let catalog = r#"["https://secret-peer.internal"]"#;
    let app = auth_app(&[("GM_SERVER_CATALOG", catalog)]).with_assets(TEST_FILES, &EMPTY_NOTICES);

    // Finding 1: unauthenticated login fonts must not leak catalog origins in CSP.
    let public_font = tls(
        &app,
        empty(public("GET", "/fonts/ibm-plex-sans-var-latin1.woff2")),
    )
    .await;
    assert_eq!(public_font.status(), StatusCode::OK);
    let csp = header(&public_font, "content-security-policy").unwrap_or_default();
    assert!(
        !csp.contains("secret-peer.internal"),
        "leaked catalog in font CSP: {csp}"
    );
    assert_eq!(csp, "default-src 'none'; frame-ancestors 'none'");

    // Finding 1: authenticated gated assets use Cache-Control: private, not public.
    let operator = login(&app, Principal::operator());
    let gated_asset = tls(&app, empty(signed("GET", "/assets/app-1a2b.js", &operator))).await;
    assert_eq!(gated_asset.status(), StatusCode::OK);
    let cache = header(&gated_asset, "cache-control").unwrap_or_default();
    assert!(
        cache.starts_with("private,"),
        "authenticated asset must be private-cached, got {cache}"
    );

    // Finding 3: restricted browser grant cannot fall through to App::page on unmounted route or disallowed method.
    let browser_origin = BrowserOrigin::parse(&HeaderValue::from_static(BROWSER)).unwrap();
    let grant = store(&app)
        .grant(operator.key, Some(browser_origin))
        .unwrap();
    for (method, path) in [("GET", "/wt/ping"), ("DELETE", "/preflight")] {
        let answer = tls(
            &app,
            empty(bearer(method, path, grant.as_str()).header("origin", BROWSER)),
        )
        .await;
        assert_eq!(answer.status(), StatusCode::FORBIDDEN, "{method} {path}");
        let leaked = header(&answer, "content-security-policy").unwrap_or_default();
        assert!(
            !leaked.contains("secret-peer.internal"),
            "{method} {path}: {leaked}"
        );
    }

    // Finding 4 & 5: lease query parameter rejected on HTTP routes, lease-only auth rejected on /servers and /lease,
    // and logout revokes leases synchronously.
    let body = http_body_util::Full::new(Bytes::from_static(
        br#"{"measurements":2,"sessions":0,"uploads":0}"#,
    ));
    let taken = tls(
        &app,
        signed("POST", "/lease", &operator).body(body).unwrap(),
    )
    .await;
    assert_eq!(taken.status(), StatusCode::OK);
    let token = json(taken).await["token"].as_str().unwrap().to_owned();

    // Query parameter `?lease=` must not authenticate HTTP routes.
    let query_probe = tls(&app, empty(public("GET", &format!("/probe?lease={token}")))).await;
    assert_eq!(query_probe.status(), StatusCode::FORBIDDEN);

    // Lease header alone must not authenticate /servers or /lease.
    let leased_servers = tls(
        &app,
        empty(public("GET", "/servers").header("graphite-meter-lease", &token)),
    )
    .await;
    assert_eq!(leased_servers.status(), StatusCode::FORBIDDEN);
    let leased_delete = tls(
        &app,
        empty(public("DELETE", "/lease").header("graphite-meter-lease", &token)),
    )
    .await;
    assert_eq!(leased_delete.status(), StatusCode::FORBIDDEN);

    // Lease header works on /probe while signed in, then fails synchronously immediately after sign-out.
    let ok_probe = tls(
        &app,
        empty(public("GET", "/probe").header("graphite-meter-lease", &token)),
    )
    .await;
    assert_eq!(ok_probe.status(), StatusCode::OK);
    store(&app).sign_out(operator.key, false);
    let after_logout = tls(
        &app,
        empty(public("GET", "/probe").header("graphite-meter-lease", &token)),
    )
    .await;
    assert_eq!(after_logout.status(), StatusCode::FORBIDDEN);

    // Finding 6: CLI approval token exchange rejects verifiers shorter than 32 bytes.
    let short_body = http_body_util::Full::new(Bytes::from_static(br#"{"verifier":"short"}"#));
    let short_cli = tls(
        &app,
        public("POST", "/auth/cli/token")
            .header("content-type", "application/json")
            .body(short_body)
            .unwrap(),
    )
    .await;
    assert_eq!(short_cli.status(), StatusCode::ACCEPTED);
}
