//! Sign-in deadlines and retry timing on paused time.
use graphite_meter_client::net::{
    Fault,
    approval::{Approval, Unapproved},
};
use graphite_meter_proto::{origin::Origin, reason::FailureReason};
use http::StatusCode;
use std::{assert_matches, future::ready, time::Duration};
use tokio::time::{Instant, sleep};

const SECOND: Duration = Duration::from_secs(1);

fn fresh() -> Approval {
    Approval::new(&Origin::parse("https://meter.example").unwrap())
}

#[tokio::test(start_paused = true)]
async fn polls_go_every_second_and_a_slow_one_is_followed_at_once() {
    let (approval, started, mut polls) = (fresh(), Instant::now(), Vec::new());
    let granted = approval
        .wait(|| {
            polls.push(started.elapsed());
            let (slow, granted) = (polls.len() == 2, polls.len() == 4);
            async move {
                if slow {
                    sleep(SECOND * 3 / 2).await;
                }
                Ok(granted.then(|| "granted".into()))
            }
        })
        .await;
    assert_eq!(granted, Ok("granted".into()));
    assert_eq!(
        polls,
        [Duration::ZERO, SECOND, SECOND * 5 / 2, SECOND * 7 / 2]
    );
}

#[tokio::test(start_paused = true)]
async fn an_approval_nobody_gives_expires_after_two_minutes_and_a_broken_answer_ends_it_at_once() {
    let started = Instant::now();
    let pending = fresh().wait(|| ready(Ok(None))).await;
    assert_eq!(pending, Err(Unapproved::Expired));
    assert_eq!(started.elapsed(), Duration::from_mins(2));
    let broken = fresh()
        .wait(|| ready(Err(Fault::Malformed("token".into()))))
        .await;
    assert_matches!(broken, Err(Unapproved::Failed(failure)) if failure.reason == FailureReason::ProtocolError);
}

#[tokio::test(start_paused = true)]
async fn network_failures_last_until_the_deadline_which_reports_one_unless_the_last_poll_recovered()
{
    let started = Instant::now();
    let failed = fresh().wait(|| ready(Err(Fault::Lost))).await;
    assert_eq!(started.elapsed(), Duration::from_mins(2));
    assert_matches!(failed,Err(Unapproved::Failed(failure)) if failure.reason == FailureReason::ConnectionLost);
    let mut polls = 0;
    let recovered = fresh()
        .wait(|| {
            polls += 1;
            ready(if polls == 120 {
                Ok(None)
            } else {
                Err(Fault::Lost)
            })
        })
        .await;
    assert_eq!(recovered, Err(Unapproved::Expired));
    assert_eq!(polls, 120);
}

#[tokio::test(start_paused = true)]
async fn a_server_error_or_timeout_polls_on_and_another_answer_ends_sign_in_at_once() {
    let (approval, started, mut polls) = (fresh(), Instant::now(), 0);
    let granted = approval
        .wait(|| {
            polls += 1;
            ready(match polls {
                1 => Err(Fault::SignInAnswer(StatusCode::SERVICE_UNAVAILABLE)),
                2 => Err(Fault::SignInAnswer(StatusCode::REQUEST_TIMEOUT)),
                _ => Ok(Some("granted".into())),
            })
        })
        .await;
    assert_eq!(
        (granted, started.elapsed()),
        (Ok("granted".into()), SECOND * 2)
    );
    for (status, reason) in [
        (StatusCode::TOO_MANY_REQUESTS, FailureReason::ClientLimit),
        (StatusCode::GONE, FailureReason::SignInRequired),
        (StatusCode::FORBIDDEN, FailureReason::ProtocolError),
    ] {
        let started = Instant::now();
        let refused = fresh()
            .wait(|| ready(Err(Fault::SignInAnswer(status))))
            .await;
        assert_matches!(refused, Err(Unapproved::Failed(failure)) if failure.reason == reason);
        assert_eq!(started.elapsed(), Duration::ZERO, "{status}");
    }
}
