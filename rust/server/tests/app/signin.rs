//! Password sign-in over the app: the page, cookies, refusals, attempt budgets, renewal and the security log.

use super::{
    auth::{
        NONCE, PUBLIC, assert_headers, auth_app, cookies, form, location, operator, public, store,
        tls,
    },
    *,
};
use graphite_meter_proto::approval::challenge;
use graphite_meter_server::auth::COUNTERS;
use std::time::Duration;

fn right() -> String {
    super::auth::VECTORS["password"]
        .as_str()
        .unwrap()
        .replace(' ', "+")
}

fn wrong() -> String {
    right().chars().rev().collect()
}

async fn post(app: &App, peer: &str, csrf: &str, cookies: &str, fields: &str) -> Response<Body> {
    let request = public("POST", "/auth/password")
        .header("origin", PUBLIC)
        .header("cookie", cookies);
    send_from(app, Endpoint::H1Tls, peer, form(request, csrf, fields)).await
}

async fn sign_in(app: &App, peer: &str, password: &str) -> Response<Body> {
    post(
        app,
        peer,
        NONCE,
        &format!("__Host-gm_login={NONCE}"),
        &format!("password={password}"),
    )
    .await
}

fn line(app: &App, last: &mut [u64; COUNTERS]) -> Option<String> {
    app.auth().security().unwrap().line(last)
}

#[tokio::test]
async fn the_sign_in_page_and_a_right_password_set_the_cookies_and_redirect() {
    let app = auth_app(&[]);
    let page = tls(
        &app,
        empty(public("GET", "/login?reason=renew&error=forged")),
    )
    .await;
    assert_eq!(page.status(), StatusCode::OK);
    assert_headers(
        &page,
        &[
            ("content-type", Some("text/html; charset=utf-8")),
            ("cache-control", Some("no-store")),
            ("x-frame-options", Some("DENY")),
            ("strict-transport-security", Some("max-age=31536000")),
            ("referrer-policy", Some("same-origin")),
            ("x-content-type-options", Some("nosniff")),
            (
                "permissions-policy",
                Some("camera=(), microphone=(), geolocation=()"),
            ),
        ],
    );
    let policy = header(&page, "content-security-policy").unwrap();
    assert!(
        policy.starts_with("default-src 'none'; style-src 'sha256-")
            && policy.ends_with("base-uri 'none'")
    );
    let cookie = header(&page, "set-cookie").unwrap().to_owned();
    let nonce = cookie
        .strip_prefix("__Host-gm_login=")
        .unwrap()
        .split(';')
        .next()
        .unwrap();
    assert!(
        cookie.ends_with("; Max-Age=599; HttpOnly; Secure; SameSite=Strict"),
        "{cookie}"
    );
    let html = text(page).await;
    assert!(html.contains(&format!(
        "<input type=\"hidden\" name=\"csrf\" value=\"{nonce}\">"
    )));
    assert!(
        html.contains("Sign in again before starting this long test.")
            && html.contains("Sign-in failed.")
    );

    let queried = public("POST", &format!("/auth/password?password={}", right()))
        .header("origin", PUBLIC)
        .header("cookie", format!("__Host-gm_login={nonce}"));
    let queried = tls(&app, form(queried, nonce, "")).await;
    assert_eq!(
        location(&queried),
        "/login?error=password",
        "a password in the query is not read"
    );
    let signed = post(
        &app,
        "192.0.2.1",
        nonce,
        &format!("__Host-gm_login={nonce}"),
        &format!("password={}", right()),
    )
    .await;
    assert_eq!(location(&signed), "/");
    let cookies: Vec<_> = cookies(&signed).collect();
    let (session, attributes) = cookies[0].split_once("; Path=/; Expires=").unwrap();
    let (expires, attributes) = attributes.split_once("; ").unwrap();
    assert!(
        expires.ends_with(" GMT") && expires.len() == 29,
        "{expires}"
    );
    assert_eq!(
        attributes,
        "Max-Age=28799; HttpOnly; Secure; SameSite=Strict"
    );
    assert!(
        cookies[1].starts_with("__Host-gm_csrf=")
            && cookies[1].ends_with("; Max-Age=28799; Secure; SameSite=Strict")
    );
    let cleared = "__Host-gm_login=; Path=/; Expires=Thu, 01 Jan 1970 00:00:01 GMT; Max-Age=0; HttpOnly; Secure";
    assert_eq!(cookies[2], format!("{cleared}; SameSite=Strict"));
    assert!(cookies[3].starts_with("__Host-gm_device="));
    assert!(cookies[3].ends_with("; Max-Age=2591999; HttpOnly; Secure; SameSite=Strict"));
    assert_eq!(cookies.len(), 4);
    let token = session.strip_prefix("__Host-gm_session=").unwrap();
    assert!(
        store(&app).cookie(token).is_some(),
        "the cookie holds the new login"
    );
    assert!(
        line(&app, &mut [0; COUNTERS])
            .unwrap()
            .starts_with("sign-ins in the last minute: local=1 oidc=0 invalid-password=1 ")
    );
}

#[tokio::test(start_paused = true)]
async fn wrong_passwords_are_refused_counted_and_throttled_until_the_minute_passes() {
    let app = auth_app(&[]);
    let mut last = [0; COUNTERS];
    let cookie = format!("__Host-gm_login={NONCE}");
    for (csrf, cookies) in [
        (NONCE, ""),
        ("another-long-unpredictable-nonce", cookie.as_str()),
    ] {
        let stale = post(
            &app,
            "192.0.2.1",
            csrf,
            cookies,
            &format!("password={}", right()),
        )
        .await;
        assert_eq!(location(&stale), "/login?error=stale");
    }
    for _ in 0..5 {
        assert_eq!(
            location(&sign_in(&app, "192.0.2.1", &wrong()).await),
            "/login?error=password"
        );
    }
    let counts = "local=0 oidc=0 invalid-password=5 oidc-failure=0 group-denial=0 replay-expiry=0 throttled=0 logout=0 \
                  cli-approval=0 capacity=0";
    assert_eq!(
        line(&app, &mut last),
        Some(format!("sign-ins in the last minute: {counts}"))
    );
    assert_eq!(
        location(&sign_in(&app, "192.0.2.1", &right()).await),
        "/login?error=throttled"
    );
    let approval = challenge("a-verifier-that-never-leaves-the-requester");
    let fields = format!("password={}&challenge={approval}", right());
    let challenged = || post(&app, "192.0.2.1", NONCE, &cookie, &fields);
    let throttled = challenged().await;
    assert_eq!(
        location(&throttled),
        format!("/login?challenge={approval}&error=throttled")
    );
    assert_eq!(
        location(&sign_in(&app, "192.0.2.2", &right()).await),
        "/",
        "another client's budget"
    );
    tokio::time::advance(Duration::from_secs(60)).await;
    let signed = challenged().await;
    assert_eq!(location(&signed), format!("/auth/cli?challenge={approval}"));
    let minute = line(&app, &mut last).unwrap();
    assert!(
        minute.starts_with("sign-ins in the last minute: local=2 oidc=0 invalid-password=0 ")
            && minute.contains(" throttled=2 ")
    );
    assert_eq!(
        line(&app, &mut last),
        None,
        "an unchanged minute writes no line"
    );
}

#[tokio::test]
async fn an_ipv6_56_holds_twice_the_attempts_of_each_64_in_it() {
    let app = auth_app(&[]);
    for (peer, wrong_passwords) in [
        ("2001:db8:1:1::1", 5),
        ("2001:db8:1:2::1", 5),
        ("2001:db8:1:3::1", 0),
    ] {
        for attempt in 0..=wrong_passwords {
            let refusal = if attempt < wrong_passwords {
                "/login?error=password"
            } else {
                "/login?error=throttled"
            };
            assert_eq!(
                location(&sign_in(&app, peer, &wrong()).await),
                refusal,
                "{peer}, attempt {attempt}"
            );
        }
    }
}

#[tokio::test]
async fn signing_in_again_ends_the_presented_login_and_its_grants() {
    let app = auth_app(&[]);
    let (prior, sibling) = (operator(&app), operator(&app));
    let grant = store(&app).grant(prior.key, None).unwrap();
    let cookies = format!(
        "__Host-gm_login={NONCE}; __Host-gm_session={}",
        prior.token.as_str()
    );
    let renewed = post(
        &app,
        "192.0.2.1",
        NONCE,
        &cookies,
        &format!("password={}", right()),
    )
    .await;
    assert_eq!(location(&renewed), "/");
    let store = store(&app);
    assert!(store.cookie(prior.token.as_str()).is_none() && store.bearer(grant.as_str()).is_none());
    assert!(store.cookie(sibling.token.as_str()).is_some());
}
