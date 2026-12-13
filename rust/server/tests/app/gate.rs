//! Mounts, request-head rules, methods, CORS and hardening headers.

use super::*;
use graphite_meter_proto::route::{Kind, Route};
use http::Version;

#[tokio::test]
async fn webtransport_sessions_are_admitted_before_their_upgrade() {
    let app = app(&[
        ALL_LISTENERS.as_slice(),
        &[("GM_MAX_SESSIONS_PER_CLIENT", "1")],
    ]
    .concat());
    let connect = async |path: &str| {
        outcome(
            &app,
            Endpoint::Quic,
            "192.0.2.1",
            empty(request("CONNECT", path)),
        )
        .await
    };
    let Outcome::WebTransport(accepted, download, _) = connect("/wt/download").await else {
        panic!("a session");
    };
    assert_eq!(accepted.status(), StatusCode::OK);
    assert_eq!(header(&accepted, "access-control-allow-origin"), Some("*"));
    let Outcome::Response(refused) = connect("/wt/download").await else {
        panic!("a refusal");
    };
    assert_eq!(
        refused.status(),
        StatusCode::TOO_MANY_REQUESTS,
        "one transfer session per client"
    );
    let Outcome::WebTransport(_, ping, _) = connect("/wt/ping").await else {
        panic!("a bus");
    };
    assert_eq!(
        active(&app).await,
        2,
        "the bus is an operation beside the session"
    );
    drop((download, ping));
    assert_eq!(active(&app).await, 0);
}

#[tokio::test]
async fn an_http11_request_names_exactly_one_valid_host() {
    let app = app(&ALL_LISTENERS);
    let bare = |version| Request::builder().uri("/nope").version(version);
    for (builder, refusal) in [
        (bare(Version::HTTP_11), "missing Host header"),
        (
            bare(Version::HTTP_11).header("host", "speed example"),
            "malformed Host header",
        ),
        (
            bare(Version::HTTP_11)
                .header("host", "a")
                .header("host", "a"),
            "more than one Host header",
        ),
    ] {
        let response = send(&app, Endpoint::H1, empty(builder)).await;
        assert_eq!(
            (response.status(), header(&response, "connection")),
            (StatusCode::BAD_REQUEST, Some("close"))
        );
        assert_eq!(text(response).await, format!("{refusal}\n"));
    }
    let valid = [
        (Endpoint::H1, bare(Version::HTTP_10)),
        (Endpoint::H2, bare(Version::HTTP_2)),
        (
            Endpoint::H1,
            bare(Version::HTTP_11).header("host", "[fe80::1%25eth0]:7246"),
        ),
    ];
    for (endpoint, builder) in valid {
        assert_eq!(
            send(&app, endpoint, empty(builder)).await.status(),
            StatusCode::NOT_FOUND
        );
    }
}

#[tokio::test]
async fn only_mounted_http_routes_answer_cors_preflights() {
    let app = app(&ALL_LISTENERS);
    let ui = "/preflight /probe /download /upload /upload/progress /lease /ws/ping /ws/progress /servers \
              /upload/checkpoint";
    let h2 = "/probe /download /upload /upload/progress /lease /upload/checkpoint";
    let companion = "/probe /download /upload";
    let quic = "/probe /download /upload /upload/progress /lease /wt/download /wt/upload /wt/ping \
                /upload/checkpoint";
    for (endpoint, routes) in [
        (Endpoint::H1, ui),
        (Endpoint::H1Tls, ui),
        (Endpoint::H2, h2),
        (Endpoint::H3Companion, companion),
        (Endpoint::Quic, quic),
    ] {
        for route in Route::ALL {
            let path = route.path();
            let mounted = routes.split_whitespace().any(|name| name == path);
            let ask = |method| send(&app, endpoint, empty(request(method, path)));
            let response = ask("OPTIONS").await;
            let preflight = response.status() == StatusCode::NO_CONTENT;
            assert_eq!(
                preflight,
                mounted && route.kind() == Kind::Http,
                "{endpoint:?} {path}"
            );
            if !preflight {
                let (method, status) = match route.kind() {
                    Kind::Http => continue,
                    Kind::WebSocket => ("GET", StatusCode::UPGRADE_REQUIRED),
                    Kind::WebTransport => ("CONNECT", StatusCode::OK),
                };
                assert_eq!(
                    ask(method).await.status() == status,
                    mounted,
                    "{endpoint:?} {path}"
                );
                continue;
            }
            let cors = [
                ("access-control-allow-origin", "*"),
                ("timing-allow-origin", "*"),
                (
                    "access-control-expose-headers",
                    "Graphite-Meter-Refusal, Retry-After",
                ),
                ("access-control-allow-methods", "GET, POST, DELETE, OPTIONS"),
                (
                    "access-control-allow-headers",
                    "Content-Type, Graphite-Meter-Lease",
                ),
                ("access-control-max-age", "7200"),
            ];
            for (name, value) in cors {
                assert_eq!(header(&response, name), Some(value), "{path} {name}");
            }
            assert_eq!(header(&response, "access-control-allow-credentials"), None);
        }
    }
}

#[tokio::test]
async fn a_method_a_route_does_not_answer_is_refused_with_the_methods_it_does() {
    let app = app(&ALL_LISTENERS);
    for (method, path, allow) in [
        ("GET", "/upload", "OPTIONS, POST"),
        ("POST", "/probe", "GET, HEAD, OPTIONS"),
    ] {
        let response = send(&app, Endpoint::H2, empty(request(method, path))).await;
        let refusal = (response.status(), header(&response, "allow"));
        assert_eq!(
            refusal,
            (StatusCode::METHOD_NOT_ALLOWED, Some(allow)),
            "{method} {path}"
        );
    }
}

#[tokio::test]
async fn head_answers_an_upload_feed_s_head_alike_on_every_listener() {
    let app = app(&ALL_LISTENERS);
    for endpoint in [Endpoint::H1, Endpoint::H1Tls, Endpoint::H2, Endpoint::Quic] {
        let id = mint(&app).await;
        let head = send(
            &app,
            endpoint,
            empty(request("HEAD", &format!("/upload/progress?id={id}"))),
        )
        .await;
        assert_eq!(
            header(&head, "content-type"),
            Some("application/x-ndjson"),
            "{endpoint:?}"
        );
        assert_eq!(
            (head.status(), text(head).await),
            (StatusCode::OK, String::new()),
            "{endpoint:?}"
        );
        let unknown = send(
            &app,
            endpoint,
            empty(request("HEAD", "/upload/progress?id=gmu_x")),
        )
        .await;
        assert_eq!(
            header(&unknown, "graphite-meter-refusal"),
            Some("invalid"),
            "{endpoint:?}"
        );
    }
}
