use std::{
    future::Future,
    task::{Context, Poll, Waker},
    time::{Duration, Instant},
};

use codexone_account_pool::{
    Error, Identity, PacingWaiters, SessionAffinity, SessionLabel, TurnStateOwners,
    TurnStateProblem,
};

fn account(id: &str) -> Identity {
    Identity {
        id: id.into(),
        namespace: format!("synthetic:{id}"),
    }
}

#[test]
fn soft_labels_are_key_scoped_with_distinct_thread_and_session_behavior() {
    let affinity = SessionAffinity::default();
    let now = Instant::now();
    let a = account("a");
    let b = account("b");
    let labels = [
        (SessionLabel::SessionId, "same"),
        (SessionLabel::ThreadId, "same"),
    ];
    affinity.observe("key-a", &labels, &a, now);
    affinity.observe("key-a", &labels, &b, now + Duration::from_secs(1));
    assert_eq!(affinity.preferred("key-a", &labels, now), Some(b));
    assert_eq!(affinity.preferred("key-a", &labels[..1], now), Some(a));
    assert_eq!(affinity.preferred("key-b", &labels, now), None);
    assert_eq!(
        affinity.preferred("key-a", &labels, now + Duration::from_secs(14401)),
        None
    );
}

#[test]
fn turn_state_ownership_is_bounded_key_scoped_and_fails_closed_on_collision() {
    let states = TurnStateOwners::default();
    let now = Instant::now();
    let a = account("a");
    let b = account("b");
    states.observe("key-a", "shared", &a, now);
    assert_eq!(
        states.owner("key-b", "shared", now),
        Err(TurnStateProblem::Unknown)
    );
    assert_eq!(states.owner("key-a", "shared", now), Ok(a.clone()));
    states.observe("key-a", "shared", &b, now);
    states.observe("key-a", "shared", &a, now);
    assert_eq!(
        states.owner("key-a", "shared", now),
        Err(TurnStateProblem::Conflict)
    );
    for label in 0..1024 {
        states.observe(
            "key-a",
            &format!("state-{label}"),
            &a,
            now + Duration::from_secs(1),
        );
    }
    assert_eq!(
        states.owner("key-a", "state-0", now + Duration::from_secs(1)),
        Ok(a)
    );
    states.observe("key-a", "shared", &b, now + Duration::from_secs(1));
    assert_eq!(
        states.owner("key-a", "shared", now + Duration::from_secs(1)),
        Ok(b)
    );
}

#[test]
fn turn_state_handoff_preserves_long_idle_turns_and_conflicts() {
    let states = TurnStateOwners::default();
    let now = Instant::now();
    let a = account("a");
    states.observe("key-a", "active", &a, now);
    states.observe("key-a", "idle", &a, now);
    states.observe("key-a", "conflict", &a, now);
    states.observe("key-a", "conflict", &account("b"), now);
    let new = TurnStateOwners::default();
    let restarted = now + Duration::from_secs(30);
    new.restore(states.handoff(now), 30, restarted);

    assert_eq!(
        new.owner("key-b", "active", restarted),
        Err(TurnStateProblem::Unknown)
    );
    assert_eq!(
        new.owner("key-a", "active", now + Duration::from_secs(7200)),
        Ok(a.clone())
    );
    assert_eq!(
        new.owner("key-a", "conflict", restarted),
        Err(TurnStateProblem::Conflict)
    );
    assert_eq!(
        new.owner("key-a", "idle", now + Duration::from_secs(14400)),
        Err(TurnStateProblem::Expired)
    );
    assert_eq!(
        new.owner("key-a", "active", now + Duration::from_secs(14400)),
        Ok(a)
    );
}

#[tokio::test(start_paused = true)]
async fn waits_are_bounded_and_cancellation_and_close_release_slots() {
    let waiters = PacingWaiters::default();
    let duration = Duration::from_secs(15);
    let mut context = Context::from_waker(Waker::noop());
    let mut pending = Vec::new();
    for _ in 0..64 {
        let mut wait = Box::pin(waiters.wait(duration));
        assert_eq!(wait.as_mut().poll(&mut context), Poll::Pending);
        pending.push(wait);
    }
    assert_eq!(waiters.wait(duration).await, Err(Error::Capacity));
    pending.pop();
    assert_eq!(waiters.wait(Duration::from_secs(1)).await, Ok(()));
    let mut close = Box::pin(waiters.close());
    assert_eq!(close.as_mut().poll(&mut context), Poll::Pending);
    for mut wait in pending {
        assert_eq!(
            wait.as_mut().poll(&mut context),
            Poll::Ready(Err(Error::Closed))
        );
    }
    close.await;
    assert_eq!(waiters.wait(duration).await, Err(Error::Closed));
}

#[test]
fn only_admission_renews_the_session_and_handoff_deducts_downtime() {
    use codexone_account_pool::SessionMatch;
    let sessions = std::sync::Arc::new(SessionAffinity::default());
    let now = Instant::now();
    let at = |s| now + Duration::from_secs(s);
    let labels = [(SessionLabel::SessionId, "synthetic")];
    let a = account("a");
    let b = account("b");
    sessions.observe("k", &labels, &a, now);
    let pending = sessions.for_admission("k", &labels).unwrap();
    assert_eq!(
        pending.resolve(at(14399)),
        Some(SessionMatch::Active(a.clone()))
    );
    assert_eq!(pending.resolve(at(14400)), Some(SessionMatch::Expired(a)));
    sessions.observe("k", &labels, &b, at(14401));
    sessions.observe("k", &labels, &b, at(24401));
    let next = SessionAffinity::default();
    next.restore(sessions.handoff(at(25001)), 900, at(25901));
    assert_eq!(next.preferred("other", &labels, at(25901)), None);
    assert_eq!(next.preferred("k", &labels, at(38800)), Some(b));
    assert_eq!(next.preferred("k", &labels, at(38801)), None);
    assert!(next.handoff(at(38801)).is_empty());
}

#[test]
fn session_capacity_evicts_the_least_recent_admission() {
    let sessions = SessionAffinity::default();
    let now = Instant::now();
    let a = account("a");
    fn labels(name: &str) -> [(SessionLabel, &str); 1] {
        [(SessionLabel::SessionId, name)]
    }
    for i in 0..SessionAffinity::CAPACITY {
        sessions.observe(
            "k",
            &labels(&i.to_string()),
            &a,
            now + Duration::from_secs(i as u64),
        );
    }
    let later = now + Duration::from_secs(1200);
    sessions.observe("k", &labels("0"), &a, later);
    sessions.observe("k", &labels("new"), &a, later);
    assert_eq!(sessions.handoff(later).len(), SessionAffinity::CAPACITY);
    assert_eq!(sessions.preferred("k", &labels("0"), later), Some(a));
    assert_eq!(sessions.preferred("k", &labels("1"), later), None);
}

#[test]
fn full_cache_preserves_shared_session_when_a_new_thread_moves() {
    let sessions = SessionAffinity::default();
    let now = Instant::now();
    let a = account("a");
    let b = account("b");
    let shared = (SessionLabel::SessionId, "shared");
    sessions.observe("k", &[shared], &a, now);
    for i in 1..SessionAffinity::CAPACITY {
        sessions.observe(
            "k",
            &[(SessionLabel::ThreadId, &i.to_string())],
            &a,
            now + Duration::from_secs(1),
        );
    }
    let later = now + Duration::from_secs(2);
    let thread = (SessionLabel::ThreadId, "new");
    sessions.observe("k", &[thread, shared], &b, later);
    assert_eq!(sessions.preferred("k", &[shared], later), Some(a));
    assert_eq!(sessions.preferred("k", &[thread], later), Some(b));
    assert_eq!(sessions.handoff(later).len(), SessionAffinity::CAPACITY);
}
