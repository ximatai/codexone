//! Ephemeral intersection of the automatic card schedule and verified usage.
//! No credit IDs, descriptions or plan names cross into admission.
use std::{collections::HashMap, sync::Mutex};

#[derive(Default, Debug)]
pub struct ResetPlans(Mutex<HashMap<String, Hint>>);

#[derive(Default, Debug)]
struct Hint {
    // (account revision, observation time, last natural reset)
    covered: Option<(i64, i64, i64)>,
    // (account revision, list time, scheduled attempt, expiry)
    scheduled: Option<(i64, i64, i64, i64)>,
}

impl ResetPlans {
    fn change(&self, id: &str, now: i64, apply: impl FnOnce(&mut Hint)) {
        let mut hints = self.0.lock().expect("reset plans");
        if hints.len() >= 64 && !hints.contains_key(id) {
            hints.retain(|_, h| {
                h.covered
                    .is_some_and(|(_, at, _)| (0..300).contains(&(now - at)))
                    || h.scheduled
                        .is_some_and(|(_, at, due, _)| due > now && (0..1800).contains(&(now - at)))
            });
            if hints.len() >= 64 {
                return;
            }
        }
        apply(hints.entry(id.into()).or_default());
    }

    pub(crate) fn observe(&self, id: &str, revision: i64, now: i64, until: Option<i64>) {
        self.change(id, now, |hint| {
            hint.covered = until.map(|end| (revision, now, end))
        });
    }

    pub fn schedule(&self, id: &str, revision: i64, now: i64, due: i64, expiry: i64) {
        self.change(id, now, |hint| {
            hint.scheduled = Some((revision, now, due, expiry))
        });
    }

    // Manual inspection can invalidate a plan, never create or extend one.
    pub fn check_listing(&self, id: &str, expiry: Option<i64>) {
        if let Some(hint) = self.0.lock().expect("reset plans").get_mut(id)
            && hint.scheduled.map(|s| s.3) != expiry
        {
            hint.scheduled = None;
        }
    }

    pub fn cancel(&self, id: &str) {
        if let Some(hint) = self.0.lock().expect("reset plans").get_mut(id) {
            hint.scheduled = None;
        }
    }

    pub fn clear(&self) {
        self.0.lock().expect("reset plans").clear();
    }

    pub fn seconds_until(&self, id: &str, revision: i64, now: i64) -> Option<i64> {
        let hints = self.0.lock().ok()?;
        let hint = hints.get(id)?;
        let (rev, read, due, _) = hint.scheduled?;
        let (observed_rev, observed, end) = hint.covered?;
        (rev == revision
            && observed_rev == revision
            && (0..1800).contains(&(now - read))
            && (0..300).contains(&(now - observed))
            && due < end
            && (1..=21600).contains(&(due - now)))
        .then_some(due - now)
    }
}

#[test]
fn both_sources_must_still_match() {
    let plans = ResetPlans::default();
    let read = |rev, now| plans.seconds_until("a", rev, now);
    plans.observe("a", 1, 100, Some(5000));
    plans.check_listing("a", Some(4500));
    assert_eq!(read(1, 100), None);
    plans.schedule("a", 1, 100, 4000, 4500);
    assert_eq!(read(1, 100), Some(3900));
    assert_eq!(read(2, 100), None);
    assert_eq!(read(1, 400), None);
    plans.observe("a", 1, 1900, Some(5000));
    assert_eq!(read(1, 1900), None);
    plans.schedule("a", 1, 1900, 4000, 4500);
    plans.check_listing("a", None);
    assert_eq!(read(1, 1900), None);
    plans.schedule("a", 1, 1900, 5000, 5500);
    assert_eq!(read(1, 1900), None);
}
