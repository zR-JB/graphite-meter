//! Tests authentication over the app, its refusals, trust, and cookie and grant access.

use super::*;
use graphite_meter_server::{
    auth::{BrowserOrigin, Identity, NewLogin, Principal, Store},
    limits::{CONNECTION_CREDIT, WINDOWS_PER_CLIENT},
    peer::ClientKeys,
};
use http::HeaderValue;
use std::sync::LazyLock;

pub(super) const PUBLIC: &str = "https://meter.example";
pub(super) const BROWSER: &str = "https://app.example";
pub(super) static VECTORS: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../../api/password.testvectors.json")).unwrap()
});
pub(super) const NONCE: &str = "a-long-unpredictable-sign-in-nonce";

pub(super) fn location(response: &Response<Body>) -> &str {
    assert_eq!(response.status(), StatusCode::SEE_OTHER);
    header(response, "location").unwrap()
}

pub(super) fn form(request: Builder, csrf: &str, fields: &str) -> Request<Full<Bytes>> {
    request
        .header("content-type", "application/x-www-form-urlencoded")
        .body(Full::new(Bytes::from(format!("csrf={csrf}&{fields}"))))
        .unwrap()
}

pub(super) fn cookies(response: &Response<Body>) -> impl Iterator<Item = &str> {
    response
        .headers()
        .get_all("set-cookie")
        .iter()
        .map(|value| value.to_str().unwrap())
}

pub(super) fn authenticated(env: &[(&str, &str)]) -> App {
    app(&[
        ALL_LISTENERS.as_slice(),
        env,
        &[
            ("GM_AUTH_PUBLIC_URL", PUBLIC),
            ("GM_ADVERTISED_NATIVE_ENDPOINTS", "http1-tls,http2,http3"),
        ],
    ]
    .concat())
}

pub(super) fn auth_app(env: &[(&str, &str)]) -> App {
    authenticated(
        &[
            env,
            &[
                ("GM_AUTH_MODE", "password"),
                ("GM_AUTH_PASSWORD_HASH", VECTORS["hash"].as_str().unwrap()),
            ],
        ]
        .concat(),
    )
}

pub(super) fn operator(app: &App) -> NewLogin {
    login(app, Principal::operator())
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
    for (origin, credentials) in [(PUBLIC, Some("true")), (BROWSER, None)] {
        let probe = public("GET", "/probe").header("origin", origin);
        let response = tls(&app, empty(probe)).await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert_headers(
            &response,
            &[
                ("access-control-allow-origin", Some(origin)),
                ("access-control-allow-credentials", credentials),
            ],
        );
    }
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
    let login = operator(&app);
    let foreign = tls(
        &app,
        empty(request("GET", "/probe").header(
            "cookie",
            format!("__Host-gm_session={}", login.token.as_str()),
        )),
    )
    .await;
    let direct = send(&app, Endpoint::H1, empty(signed("GET", "/probe", &login))).await;
    for response in [foreign, direct] {
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert_headers(
            &response,
            &[
                ("graphite-meter-auth", Some("required")),
                ("strict-transport-security", None),
            ],
        );
    }
    let root = send(&app, Endpoint::H1, empty(public("GET", "/"))).await;
    assert_eq!(
        root.status(),
        StatusCode::TEMPORARY_REDIRECT,
        "the clear listener sends the app root to HTTPS"
    );
    for (peer, proto, status) in [
        ("10.0.0.2", "https", StatusCode::OK),
        ("10.0.0.2", "wss", StatusCode::OK),
        ("10.0.0.2", "http", StatusCode::FORBIDDEN),
        ("192.0.2.1", "https", StatusCode::FORBIDDEN),
    ] {
        let forwarded = signed("GET", "/probe", &login)
            .header("x-forwarded-proto", proto)
            .header("x-forwarded-host", "meter.example")
            .header("x-real-ip", "192.0.2.9");
        let answer = send_from(&app, Endpoint::H1, peer, empty(forwarded)).await;
        assert_eq!(answer.status(), status, "{peer} {proto}");
    }
}

#[tokio::test]
async fn a_cookie_login_measures_from_the_public_origin_and_proves_csrf_for_writes() {
    let app = auth_app(&[]);
    let login = operator(&app);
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
    let cross = signed("GET", "/probe", &login).header("sec-fetch-site", "cross-site");
    let mut elsewhere = signed("GET", "/probe", &login);
    elsewhere
        .headers_mut()
        .unwrap()
        .insert("origin", HeaderValue::from_static(BROWSER));
    for refused in [unproved, cross, elsewhere] {
        assert_eq!(
            tls(&app, empty(refused)).await.status(),
            StatusCode::FORBIDDEN
        );
    }
}

#[tokio::test]
async fn grants_measure_only_where_they_may_and_end_with_their_login() {
    let app = auth_app(&[("GM_SERVER_CATALOG", r#"["https://secret-peer.internal"]"#)]);
    let login = operator(&app);
    let origin = BrowserOrigin::parse(&HeaderValue::from_static(BROWSER)).unwrap();
    let grant = store(&app).grant(login.key, Some(origin)).unwrap();
    let browser =
        |method, path, origin: &str| bearer(method, path, grant.as_str()).header("origin", origin);
    let probe = tls(&app, empty(browser("GET", "/probe", BROWSER))).await;
    assert_eq!(probe.status(), StatusCode::OK);
    assert_headers(
        &probe,
        &[
            ("access-control-allow-origin", Some(BROWSER)),
            ("access-control-allow-credentials", None),
        ],
    );
    for (method, path, origin) in [
        ("GET", "/servers", BROWSER),
        ("GET", "/probe", PUBLIC),
        ("GET", "/probe", ""),
        ("GET", "/", BROWSER),
        ("GET", "/wt/ping", BROWSER),
        ("DELETE", "/preflight", BROWSER),
    ] {
        let refused = tls(&app, empty(browser(method, path, origin))).await;
        assert_eq!(
            refused.status(),
            StatusCode::FORBIDDEN,
            "{method} {path} from {origin:?}"
        );
        let policy = header(&refused, "content-security-policy").unwrap_or_default();
        assert!(
            !policy.contains("secret-peer.internal"),
            "{method} {path}: {policy}"
        );
    }
    let grant = store(&app).grant(login.key, None).unwrap();
    let native = |path| tls(&app, empty(bearer("GET", path, grant.as_str())));
    assert_eq!(native("/servers").await.status(), StatusCode::OK);
    assert!(store(&app).sign_out(login.key, false));
    let ended = native("/probe").await;
    assert_eq!(header(&ended, "graphite-meter-auth"), Some("required"));
}

#[tokio::test]
async fn password_logins_fund_windows_past_one_client_s_share() {
    // Three logins at a client's share each pass the principal's double share unless it is exempt.
    let share = WINDOWS_PER_CLIENT * CONNECTION_CREDIT;
    let funded = |app: &App| {
        let held: Vec<_> = (0..3)
            .map(|_| {
                let token = operator(app).token;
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
