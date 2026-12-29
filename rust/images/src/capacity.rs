use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use codexone_http_upstream::CancellationToken;
use tokio::{
    sync::{Notify, OwnedSemaphorePermit, Semaphore},
    time::{Instant, timeout},
};

use crate::{ExecutionOutcome, ImageError};

/// One fair pool per data service. The caller bounds waiting requests via ingress capacity and
/// holds the permit through delivery and finalization, independently of durable accounting.
const MAX_CAPACITY: usize = 8;

struct CapacityState {
    limit: AtomicUsize,
    active: AtomicUsize,
    changed: Notify,
}

#[derive(Clone)]
pub struct ImageCapacity {
    permits: Arc<Semaphore>,
    state: Arc<CapacityState>,
}

pub struct ImagePermit {
    _permit: OwnedSemaphorePermit,
    state: Arc<CapacityState>,
}

impl Drop for ImagePermit {
    fn drop(&mut self) {
        self.state.active.fetch_sub(1, Ordering::AcqRel);
        self.state.changed.notify_one();
    }
}

impl Default for ImageCapacity {
    fn default() -> Self {
        Self::new(2).expect("default Images capacity is valid")
    }
}

impl ImageCapacity {
    pub fn new(limit: usize) -> Result<Self, ImageError> {
        validate_limit(limit)?;
        Ok(Self {
            permits: Arc::new(Semaphore::new(MAX_CAPACITY)),
            state: Arc::new(CapacityState {
                limit: AtomicUsize::new(limit),
                active: AtomicUsize::new(0),
                changed: Notify::new(),
            }),
        })
    }

    /// Change the limit without replacing the shared pool. Existing requests keep their permits,
    /// while waiters observe the new limit before they are admitted.
    pub fn set_limit(&self, limit: usize) -> Result<(), ImageError> {
        validate_limit(limit)?;
        self.state.limit.store(limit, Ordering::Release);
        self.state.changed.notify_waiters();
        Ok(())
    }

    /// Acquire after authorization checks and before creating an execution intent.
    pub async fn acquire(
        &self,
        cancellation: &CancellationToken,
    ) -> Result<ImagePermit, ImageError> {
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(capacity_exhausted());
            }
            let permit = tokio::select! {
                biased;
                _ = cancellation.cancelled() => return Err(ImageError::cancelled(ExecutionOutcome::NotDispatched)),
                permit = timeout(remaining, self.permits.clone().acquire_owned()) => match permit {
                    Ok(Ok(permit)) => permit,
                    Ok(Err(_)) => unreachable!("the Images capacity pool is never closed"),
                    Err(_) => return Err(capacity_exhausted()),
                }
            };
            let admitted =
                self.state
                    .active
                    .fetch_update(Ordering::AcqRel, Ordering::Acquire, |active| {
                        (active < self.state.limit.load(Ordering::Acquire)).then_some(active + 1)
                    });
            if admitted.is_ok() {
                return Ok(ImagePermit {
                    _permit: permit,
                    state: self.state.clone(),
                });
            }
            drop(permit);
            let changed = self.state.changed.notified();
            tokio::select! {
                biased;
                _ = cancellation.cancelled() => return Err(ImageError::cancelled(ExecutionOutcome::NotDispatched)),
                _ = changed => {},
                _ = tokio::time::sleep(Duration::from_millis(10)) => {},
            }
        }
    }
}

fn validate_limit(limit: usize) -> Result<(), ImageError> {
    if !(1..=MAX_CAPACITY).contains(&limit) {
        return Err(ImageError::new(
            500,
            "invalid_image_capacity",
            ExecutionOutcome::NotDispatched,
        ));
    }
    Ok(())
}

fn capacity_exhausted() -> ImageError {
    let mut error = ImageError::new(
        429,
        "image_capacity_exhausted",
        ExecutionOutcome::NotDispatched,
    );
    error.retry_after = Some("1".to_owned());
    error.cooldown_seconds = Some(1);
    error
}
