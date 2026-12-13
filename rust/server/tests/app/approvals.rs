//! Tests sign-in approvals over the app, with the browser page, approval and verifier exchanges bound to their origin.

use super::{
    auth::{BROWSER, auth_app, form, location, operator, public, signed, store, tls},
    *,
};
use graphite_meter_proto::approval::challenge;
use graphite_meter_server::auth::{BrowserOrigin, NewLogin};
use http::HeaderValue;
use std::time::Duration;

const VERIFIER: &str = "a-verifier-that-never-leaves-the-requester";

async fn page(app: &App, path: &str, login: Option<&NewLogin>) -> Response<Body> {
    let request = match login {
        Some(login) => signed("GET", path, login),
        None => public("GET", path),
    };
    tls(app, empty(request)).await
}

async fn approve(app: &App, path: &str, login: &NewLogin, challenge: &str) -> Response<Body> {
    let request = form(
        signed("POST", path, login),
        login.csrf.as_str(),
        &format!("challenge={challenge}"),
    );
    tls(app, request).await
}

async fn exchange(app: &App, path: &str, origin: Option<&str>, body: Value) -> Response<Body> {
    let mut request = public("POST", path).header("content-type", "application/json");
    if let Some(origin) = origin {
        request = request.header("origin", origin);
    }
    tls(app, document(request, body)).await
}

fn verifier(verifier: &str) -> Value {
    json!({"verifier": verifier})
}

async fn pending(response: Response<Body>) -> bool {
    response.status() == StatusCode::ACCEPTED && text(response).await == r#"{"status":"pending"}"#
}

#[tokio::test(start_paused = true)]
async fn a_browser_approval_is_replayable_briefly_and_only_at_its_origin() {
    let app = auth_app(&[]);
    let operator = operator(&app);
    let approval = challenge(VERIFIER);
    let path =
        format!("/auth/browser?challenge={approval}&client_origin=https%3A%2F%2Fapp.example");
    assert_eq!(
        location(&page(&app, &path, None).await),
        format!("/login?challenge={approval}")
    );
    let navigated = public("GET", &path)
        .header("sec-fetch-site", "cross-site")
        .header("sec-fetch-mode", "navigate")
        .header("sec-fetch-dest", "document");
    let html = text(tls(&app, empty(navigated)).await).await;
    assert!(
        html.contains("Continue sign-in")
            && html.contains(&format!("href=\"/auth/cli?challenge={approval}\""))
    );
    let terminal = page(&app, &format!("/auth/cli?challenge={approval}"), None).await;
    assert_eq!(
        location(&terminal),
        path,
        "the terminal page sends a browser challenge to its own page"
    );

    let shown = page(&app, &path, Some(&operator)).await;
    assert_eq!(shown.status(), StatusCode::OK);
    let html = text(shown).await;
    assert!(
        html.contains("<strong>https://app.example</strong>")
            && html.contains("action=\"/auth/browser/approve\"")
    );
    let elsewhere = page(
        &app,
        &path.replace("app.example", "other.example"),
        Some(&operator),
    )
    .await;
    assert_eq!(elsewhere.status(), StatusCode::FORBIDDEN);
    let token = "/auth/browser/token";
    let redeem = || exchange(&app, token, Some(BROWSER), verifier(VERIFIER));
    assert!(pending(redeem().await).await, "not yet approved");
    assert_eq!(
        approve(&app, "/auth/cli/approve", &operator, &approval)
            .await
            .status(),
        StatusCode::FORBIDDEN
    );
    assert!(
        text(approve(&app, "/auth/browser/approve", &operator, &approval).await)
            .await
            .contains("Browser client approved")
    );

    let check_origin = async || {
        let other = "https://other.example";
        let response = exchange(&app, token, Some(other), verifier(VERIFIER)).await;
        assert_eq!(
            header(&response, "access-control-allow-origin"),
            Some(other)
        );
        assert!(pending(response).await, "another origin's exchange");
        assert!(
            pending(exchange(&app, "/auth/cli/token", None, verifier(VERIFIER)).await).await,
            "a native exchange"
        );
    };
    check_origin().await;
    for (origin, document) in [
        (None, verifier(VERIFIER)),
        (Some("http://app.example"), verifier(VERIFIER)),
        (Some("https://app.example:443"), verifier(VERIFIER)),
        (Some(BROWSER), verifier(&VERIFIER[..31])),
        (Some(BROWSER), json!({})),
    ] {
        assert_eq!(
            exchange(&app, token, origin, document.clone())
                .await
                .status(),
            StatusCode::FORBIDDEN,
            "{origin:?} {document}"
        );
    }
    let issued = redeem().await;
    assert_eq!(
        header(&issued, "access-control-allow-origin"),
        Some(BROWSER)
    );
    assert_eq!(header(&issued, "access-control-allow-credentials"), None);
    let issued = json(issued).await;
    assert!(issued["expires"].as_u64().unwrap() > 1_700_000_000_000);
    assert!(issued["remainingMs"].as_u64().unwrap() > 28_700_000);
    assert_eq!(issued["maximumLifetimeMs"], 28_800_000);
    let grant = store(&app)
        .bearer(issued["token"].as_str().unwrap())
        .unwrap();
    assert_eq!(
        grant.browser().map(BrowserOrigin::header),
        Some(&HeaderValue::from_static(BROWSER))
    );
    let again = json(redeem().await).await;
    assert_eq!(again["token"], issued["token"]);
    check_origin().await;
    assert_eq!(
        page(&app, &path, Some(&operator)).await.status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        approve(&app, "/auth/browser/approve", &operator, &approval)
            .await
            .status(),
        StatusCode::FORBIDDEN
    );
    let browser = BrowserOrigin::parse(&HeaderValue::from_static(BROWSER));
    for _ in 1..8 {
        store(&app).grant(operator.key, browser.clone()).unwrap();
    }
    assert!(
        store(&app).grant(operator.key, browser).is_err(),
        "the login holds eight grants"
    );
    let full = json(redeem().await).await;
    assert_eq!(full["token"], issued["token"]);

    tokio::time::advance(Duration::from_secs(30)).await;
    let late = redeem().await;
    assert_eq!(late.status(), StatusCode::GONE);
    assert!(
        store(&app)
            .bearer(issued["token"].as_str().unwrap())
            .is_some()
    );
}

#[tokio::test]
async fn a_terminal_approval_needs_at_least_32_verifier_bytes() {
    let app = auth_app(&[]);
    let operator = operator(&app);
    for length in [31, 32] {
        let proof = &VERIFIER[..length];
        let approval = challenge(proof);
        let path = format!("/auth/cli?challenge={approval}");
        assert_eq!(
            page(&app, &path, Some(&operator)).await.status(),
            StatusCode::OK
        );
        let approved = approve(&app, "/auth/cli/approve", &operator, &approval).await;
        assert_eq!(approved.status(), StatusCode::OK);
        let exchanged = exchange(&app, "/auth/cli/token", None, verifier(proof)).await;
        if length == 31 {
            assert!(pending(exchanged).await);
        } else {
            assert_eq!(exchanged.status(), StatusCode::OK);
            assert!(json(exchanged).await["token"].is_string());
        }
    }
}
