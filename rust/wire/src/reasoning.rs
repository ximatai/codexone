//! Ordered names shared by catalog policy, context tracking and quota priming.
pub const EFFORTS: [&str; 9] = [
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
    "persistent",
];

/// The wire spelling of a policy label. Never expand it into additional grants.
pub fn wire_effort(policy: &str) -> &str {
    match policy {
        "persistent" => "disabled",
        other => other,
    }
}

/// Context facts are policy labels. Admission metadata keeps the original wire spelling.
pub fn policy_effort(wire: &str) -> &str {
    match wire {
        "disabled" => "persistent",
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_round_trip_and_fit_the_context_mask() {
        const {
            assert!(EFFORTS.len() <= u16::BITS as usize);
        }
        for effort in EFFORTS {
            assert_eq!(policy_effort(wire_effort(effort)), effort);
        }
        assert_eq!(wire_effort("persistent"), "disabled");
    }
}
