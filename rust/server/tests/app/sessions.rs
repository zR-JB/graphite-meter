//! Tests sessions over the app, with the sockets a lease opens, sign-out and the upload ownership a login decides.

use super::{
    auth::{
        BROWSER, PUBLIC, auth_app, bearer, cookies, form, location, login, operator, public,
        signed, store, tls,
    },
    *,
};
use graphite_meter_proto::lease::UNUSED_BOUND;
use graphite_meter_server::{
    auth::{COUNTERS, NewLogin, Principal},
    transport::websocket::Socket,
};
use std::time::Duration;

const NONCE: &str = "dGhlIHNhbXBsZSBub25jZQ==";

fn websocket(path: &str, origin: &str) -> Request<Full<Bytes>> {
    let request = public("GET", path)
        .header("origin", origin)
        .header("connection", "Upgrade")
        .header("upgrade", "websocket")
        .header("sec-websocket-version", "13")
        .header("sec-websocket-key", NONCE);
    empty(request)
}

async fn take(app: &App, login: &NewLogin, body: Value) -> Lease {
    let request = document(signed("POST", "/lease", login), body);
    granted(tls(app, request).await).await
}

#[tokio::test(start_paused = true)]
async fn a_lease_authenticates_sockets_from_its_origin_until_unused_or_signed_out() {
    let app = auth_app(&[]);
    let login = operator(&app);
    let lease = take(&app, &login, json!({"measurements": 2, "sessions": 0})).await;
    let token = &lease.token;
    assert!(token.starts_with("gml_"));
    let path = format!("/ws/ping?lease={token}");
    for _ in 0..3 {
        let opened = outcome(&app, Endpoint::H1Tls, "192.0.2.1", websocket(&path, PUBLIC)).await;
        assert!(
            matches!(opened, Outcome::WebSocket(..)),
            "a lease opens one socket after another"
        );
    }
    let foreign = tls(&app, websocket(&path, BROWSER)).await;
    assert_eq!(header(&foreign, "graphite-meter-auth"), Some("required"));
    tokio::time::sleep(UNUSED_BOUND + Duration::from_millis(1)).await;
    let unused = tls(&app, websocket(&path, PUBLIC)).await;
    assert_eq!(header(&unused, "graphite-meter-auth"), Some("required"));
    let lease = take(&app, &login, json!({"measurements": 1, "sessions": 0})).await;
    let token = &lease.token;
    let path = format!("/ws/ping?lease={token}");
    let leased = |method, path| public(method, path).header("graphite-meter-lease", token);
    for refused in [
        public("GET", &format!("/probe?lease={token}")),
        leased("GET", "/servers"),
        leased("DELETE", "/lease"),
    ] {
        assert_eq!(
            tls(&app, empty(refused)).await.status(),
            StatusCode::FORBIDDEN
        );
    }
    let probe = || tls(&app, empty(leased("GET", "/probe")));
    assert_eq!(probe().await.status(), StatusCode::OK);
    assert!(store(&app).sign_out(login.key, false));
    assert_eq!(probe().await.status(), StatusCode::FORBIDDEN);
    let signed_out = tls(&app, websocket(&path, PUBLIC)).await;
    assert_eq!(header(&signed_out, "graphite-meter-auth"), Some("required"));
}

#[tokio::test]
async fn sign_out_proves_csrf_and_ends_the_login_or_every_login_of_its_subject() {
    let app = auth_app(&[]);
    let current = operator(&app);
    let report = json(tls(&app, empty(signed("GET", "/auth/session", &current))).await).await;
    assert_eq!(
        (report["name"].as_str(), report["provider"].as_str()),
        (Some("Local operator"), Some("local"))
    );
    assert_eq!(report["csrf"].as_str(), Some(current.csrf.as_str()));
    assert_eq!(report["maximumLifetimeMs"], 28_800_000);
    assert!(
        report["remainingMs"].as_u64().unwrap() > 28_700_000
            && report["expires"].as_str().unwrap().ends_with('Z')
    );
    for scope in ["", "all"] {
        let (current, sibling, other) = (
            operator(&app),
            operator(&app),
            login(&app, Principal::oidc("other")),
        );
        let logout = |csrf: &str| {
            form(
                signed("POST", "/auth/logout", &current),
                csrf,
                &format!("scope={scope}"),
            )
        };
        assert_eq!(
            tls(&app, logout("forged-proof-of-the-csrf-token"))
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
        let signed_out = tls(&app, logout(current.csrf.as_str())).await;
        assert_eq!(location(&signed_out), "/login?reason=signed_out");
        let cleared: Vec<_> = cookies(&signed_out).collect();
        let expired = "=; Path=/; Expires=Thu, 01 Jan 1970 00:00:01 GMT; Max-Age=0";
        assert_eq!(
            cleared,
            [
                format!("__Host-gm_session{expired}; HttpOnly; Secure; SameSite=Strict"),
                format!("__Host-gm_login{expired}; HttpOnly; Secure; SameSite=Strict"),
                format!("__Host-gm_csrf{expired}; Secure; SameSite=Strict"),
            ]
        );
        let store = store(&app);
        assert!(
            store.cookie(current.token.as_str()).is_none()
                && store.cookie(other.token.as_str()).is_some()
        );
        assert_eq!(
            store.cookie(sibling.token.as_str()).is_some(),
            scope.is_empty(),
            "scope {scope:?}"
        );
    }
    let minute = app
        .auth()
        .security()
        .unwrap()
        .line(&mut [0; COUNTERS])
        .unwrap();
    assert!(minute.contains(" logout=2 "), "{minute}");
}

async fn upload_lease(app: &App, login: &NewLogin) -> Lease {
    take(
        app,
        login,
        json!({"measurements": 1, "sessions": 0, "uploads": 1}),
    )
    .await
}

#[tokio::test]
async fn an_upload_belongs_to_the_login_or_grant_that_started_it() {
    let app = auth_app(&[]);
    let (owner, sibling) = (operator(&app), operator(&app));
    let lease = upload_lease(&app, &owner).await;
    let id = &lease.uploads[0];
    let started = signed("POST", &format!("/upload?id={id}"), &owner)
        .body(Full::new(Bytes::from_static(b"abc")));
    assert_eq!(
        text(tls(&app, started.unwrap()).await).await,
        r#"{"bytes":3}"#
    );
    let checkpoint = format!("/upload/checkpoint?id={id}");
    let grant = store(&app).grant(owner.key, None).unwrap();
    for refused in [
        signed("POST", &checkpoint, &sibling),
        bearer("POST", &checkpoint, grant.as_str()),
    ] {
        let refused = tls(&app, empty(refused)).await;
        assert_eq!(
            header(&refused, "graphite-meter-refusal"),
            Some("owner-mismatch")
        );
    }
    assert_eq!(
        json(tls(&app, empty(signed("POST", &checkpoint, &owner))).await).await["bytes"],
        3
    );
}

#[tokio::test]
async fn a_progress_socket_presenting_the_lease_attaches_its_feed() {
    let app = auth_app(&[]);
    let owner = operator(&app);
    let lease = upload_lease(&app, &owner).await;
    let (token, id) = (&lease.token, &lease.uploads[0]);
    let open = websocket(&format!("/ws/progress?id={id}&lease={token}"), PUBLIC);
    let opened = outcome(&app, Endpoint::H1Tls, "192.0.2.1", open).await;
    assert!(matches!(opened, Outcome::WebSocket(_, Socket::Feed(..))));
}

#[tokio::test]
async fn an_upload_socket_requires_its_owners_lease_and_origin() {
    let app = auth_app(&[("GM_UPLOAD_SOCKET", "true")]);
    let owner = upload_lease(&app, &operator(&app)).await;
    let sibling = upload_lease(&app, &operator(&app)).await;
    let path = |token: &str| format!("/ws/upload?id={}&lease={token}", owner.uploads[0]);
    let open = || websocket(&path(&owner.token), PUBLIC);
    let joined = outcome(&app, Endpoint::H1Tls, "192.0.2.1", open()).await;
    assert!(matches!(joined, Outcome::WebSocket(_, Socket::Upload(..))));
    drop(joined);
    let foreign = tls(&app, websocket(&path(&owner.token), BROWSER)).await;
    assert_eq!(header(&foreign, "graphite-meter-auth"), Some("required"));
    let other = tls(&app, websocket(&path(&sibling.token), PUBLIC)).await;
    assert_eq!(
        header(&other, "graphite-meter-refusal"),
        Some("owner-mismatch")
    );
}
