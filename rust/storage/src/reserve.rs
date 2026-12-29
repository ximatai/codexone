use rusqlite::{Connection, OptionalExtension, Transaction, params};

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct QuotaReserve {
    pub percent: i64,
    pub updated_at: Option<i64>,
}

impl QuotaReserve {
    pub fn read(db: &Connection, account_id: &str) -> rusqlite::Result<Self> {
        let exists: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='account_quota_reserve')",
            [], |row| row.get(0))?;
        if !exists { return Ok(Self::default()); }
        db.query_row(
            "SELECT percent, updated_at FROM account_quota_reserve WHERE account_id=?",
            [account_id], |row| Ok(Self { percent: row.get(0)?, updated_at: row.get(1)? }))
            .optional().map(|v| v.unwrap_or_default())
    }

    pub fn write(tx: &Transaction<'_>, account_id: &str, percent: i64, now: i64) -> rusqlite::Result<()> {
        if !(0..=95).contains(&percent) { return Err(rusqlite::Error::InvalidParameterName("percent".into())); }
        tx.execute_batch("CREATE TABLE IF NOT EXISTS account_quota_reserve (account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE, percent INTEGER NOT NULL CHECK(percent BETWEEN 0 AND 95), updated_at INTEGER NOT NULL)")?;
        tx.execute("INSERT INTO account_quota_reserve(account_id, percent, updated_at) VALUES(?,?,?) ON CONFLICT(account_id) DO UPDATE SET percent=excluded.percent, updated_at=excluded.updated_at", params![account_id, percent, now])?;
        Ok(())
    }

    pub fn scale_used(raw: f64, percent: i64) -> f64 {
        if percent == 0 || !raw.is_finite() { return raw; }
        (raw / (100.0 - percent as f64) * 100.0).min(100.0)
    }

    pub fn scale_remaining(raw: f64, percent: i64) -> f64 {
        if percent == 0 || !raw.is_finite() { return raw; }
        ((raw - percent as f64) / (100.0 - percent as f64) * 100.0).clamp(0.0, 100.0)
    }
}

#[cfg(test)]
mod tests {
    use super::QuotaReserve;
    #[test]
    fn reserve_scales_remaining_at_the_protection_line() {
        assert_eq!(QuotaReserve::scale_remaining(100.0, 50), 100.0);
        assert_eq!(QuotaReserve::scale_remaining(50.0, 50), 0.0);
        assert_eq!(QuotaReserve::scale_used(25.0, 50), 50.0);
        assert_eq!(QuotaReserve::scale_used(50.0, 50), 100.0);
    }

    #[test]
    fn missing_extension_table_is_zero() {
        let db = rusqlite::Connection::open_in_memory().unwrap();
        assert_eq!(QuotaReserve::read(&db, "account").unwrap(), QuotaReserve::default());
    }
}
