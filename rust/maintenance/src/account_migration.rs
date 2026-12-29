use std::fs::OpenOptions;
use std::io::{self, BufRead, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;

use aes_gcm::aead::{AeadInPlace, KeyInit, OsRng, rand_core::RngCore};
use aes_gcm::{Aes256Gcm, Nonce, Tag};
use base64::{Engine, engine::general_purpose::STANDARD};
use codexone_storage::{AccountCredentialCipher, AccountCredentialContext, Database};
use pbkdf2::pbkdf2_hmac;
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use zeroize::Zeroizing;

use crate::{Error, Result, audit, now};

const FORMAT: i64 = 1;
const TTL: i64 = 24 * 60 * 60;
// Offline administrator migrations favor a deliberately expensive password
// derivation because packages are created infrequently and never in a request
// path. This keeps one-time passwords costly to guess without another service.
const KDF_ROUNDS: u32 = 600_000;
const MAX_PACKAGE: usize = 128 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Package {
    format: i64,
    account_id: String,
    namespace: String,
    revision: i64,
    credential_version: i64,
    mode: String,
    authorization: String,
    created_at_epoch: i64,
    issued_at: i64,
    expires_at: i64,
    replay_id: String,
    salt: String,
    nonce: String,
    ciphertext: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Summary {
    account_id: String,
    namespace: String,
    mode: String,
    authorization: String,
    credential_expires_at: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ImportAudit {
    replay_id: String,
    summary: Summary,
}

pub(crate) fn export(
    database: &Path,
    account: &str,
    destination: &Path,
    protection: &AccountCredentialCipher,
    password_fd: Option<i32>,
) -> Result<Summary> {
    let password = read_password("Migration password: ", password_fd)?;
    export_with_password(database, account, destination, protection, &password)
}

fn export_with_password(
    database: &Path,
    account: &str,
    destination: &Path,
    protection: &AccountCredentialCipher,
    password: &[u8],
) -> Result<Summary> {
    let db = Database::open_for_credential_maintenance(database)?;
    let row = db.connection().query_row(
        "SELECT id,namespace,revision,credential_version,mode,authorization,sealed_credential,created_at_epoch
           FROM accounts WHERE id=?1",
        [account],
        |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, i64>(2)?, row.get::<_, i64>(3)?, row.get::<_, String>(4)?, row.get::<_, String>(5)?, row.get::<_, String>(6)?, row.get::<_, i64>(7)?)),
    ).optional()?.ok_or(Error::Invalid)?;
    let context = AccountCredentialContext::new(&row.0, &row.1, row.3)?;
    let credential = protection.open(&row.6, &context)?;
    let issued = now()?;
    let mut salt = [0u8; 16];
    let mut nonce = [0u8; 12];
    OsRng
        .try_fill_bytes(&mut salt)
        .map_err(|_| Error::Storage)?;
    OsRng
        .try_fill_bytes(&mut nonce)
        .map_err(|_| Error::Storage)?;
    let key = derive_key(password, &salt);
    let cipher = Aes256Gcm::new((&*key).into());
    let mut plaintext = Zeroizing::new(credential.migration_bytes()?);
    let mut package = Package {
        format: FORMAT,
        account_id: row.0.clone(),
        namespace: row.1.clone(),
        revision: row.2,
        credential_version: row.3,
        mode: row.4.clone(),
        authorization: row.5.clone(),
        created_at_epoch: row.7,
        issued_at: issued,
        expires_at: issued + TTL,
        replay_id: hex::encode(random_id()),
        salt: STANDARD.encode(salt),
        nonce: STANDARD.encode(nonce),
        ciphertext: String::new(),
    };
    let aad = metadata_aad(&package)?;
    let tag = cipher
        .encrypt_in_place_detached(Nonce::from_slice(&nonce), &aad, &mut plaintext)
        .map_err(|_| Error::Credential)?;
    let mut combined = Vec::with_capacity(plaintext.len() + tag.len());
    combined.extend_from_slice(&plaintext);
    combined.extend_from_slice(&tag);
    package.ciphertext = STANDARD.encode(combined);
    let encoded = serde_json::to_vec(&package)?;
    if encoded.len() > MAX_PACKAGE {
        return Err(Error::Capacity);
    }
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(destination)?;
    file.write_all(&encoded)?;
    file.sync_all()?;
    Ok(Summary {
        account_id: row.0,
        namespace: row.1,
        mode: row.4,
        authorization: row.5,
        credential_expires_at: credential.expires_at_unix_seconds(),
    })
}

pub(crate) fn import(
    database: &Path,
    source: &Path,
    protection: &AccountCredentialCipher,
    password_fd: Option<i32>,
) -> Result<Summary> {
    let password = read_password("Migration password: ", password_fd)?;
    import_with_password(database, source, protection, &password, true)
}

fn import_with_password(
    database: &Path,
    source: &Path,
    protection: &AccountCredentialCipher,
    password: &[u8],
    confirm_import: bool,
) -> Result<Summary> {
    let metadata = source.symlink_metadata()?;
    if !metadata.file_type().is_file()
        || metadata.nlink() != 1
        || metadata.uid() != unsafe { libc::geteuid() }
        || metadata.mode() & 0o077 != 0
        || metadata.size() > MAX_PACKAGE as u64
    {
        return Err(Error::Invalid);
    }
    let mut data = Vec::new();
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(source)?
        .take((MAX_PACKAGE + 1) as u64)
        .read_to_end(&mut data)?;
    if data.len() > MAX_PACKAGE {
        return Err(Error::Capacity);
    }
    let package: Package = serde_json::from_slice(&data)?;
    let current = now()?;
    if package.format != FORMAT
        || package.issued_at > current
        || package.expires_at < current
        || package.expires_at - package.issued_at > TTL
        || !valid_replay_id(&package.replay_id)
    {
        return Err(Error::Invalid);
    }
    let salt = decode_fixed::<16>(&package.salt)?;
    let nonce = decode_fixed::<12>(&package.nonce)?;
    let key = derive_key(password, &salt);
    let cipher = Aes256Gcm::new((&*key).into());
    let mut combined = STANDARD
        .decode(&package.ciphertext)
        .map_err(|_| Error::Invalid)?;
    if combined.len() < 16 {
        return Err(Error::Invalid);
    }
    let tag = combined.split_off(combined.len() - 16);
    let aad = metadata_aad(&package)?;
    cipher
        .decrypt_in_place_detached(
            Nonce::from_slice(&nonce),
            &aad,
            &mut combined,
            Tag::from_slice(&tag),
        )
        .map_err(|_| Error::Credential)?;
    let credential = codexone_storage::AccountCredential::from_migration_bytes(&combined)?;
    let summary = Summary {
        account_id: package.account_id.clone(),
        namespace: package.namespace.clone(),
        mode: package.mode.clone(),
        authorization: package.authorization.clone(),
        credential_expires_at: credential.expires_at_unix_seconds(),
    };
    eprintln!(
        "Import account {} in namespace {} (mode {}, authorization {}, credential expiry {}).",
        summary.account_id,
        summary.namespace,
        summary.mode,
        summary.authorization,
        summary.credential_expires_at
    );
    if confirm_import && !confirm("Type 'yes' to import this account: ")? {
        return Err(Error::Conflict);
    }
    let mut db = Database::open_for_credential_maintenance(database)?;
    let tx = db.begin_immediate()?;
    let replayed: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM maintenance_events WHERE action='account_import' AND json_extract(record_json,'$.replayId')=?1)",
        [&package.replay_id],
        |row| row.get(0),
    )?;
    if replayed {
        return Err(Error::Conflict);
    }
    let conflict: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM accounts WHERE id=?1 OR namespace=?2)",
        params![package.account_id, package.namespace],
        |r| r.get(0),
    )?;
    if conflict {
        return Err(Error::Conflict);
    }
    let context = AccountCredentialContext::new(
        &package.account_id,
        &package.namespace,
        package.credential_version,
    )?;
    let envelope = protection.seal(&credential, &context)?;
    tx.execute("INSERT INTO accounts(id,namespace,revision,credential_version,mode,authorization,sealed_credential,refresh_intent,created_at_epoch) VALUES(?1,?2,?3,?4,?5,?6,?7,NULL,?8)", params![package.account_id, package.namespace, package.revision, package.credential_version, package.mode, package.authorization, envelope, package.created_at_epoch])?;
    audit(
        &tx,
        "account_import",
        &ImportAudit {
            replay_id: package.replay_id.clone(),
            summary,
        },
        current,
    )?;
    tx.commit()?;
    Ok(Summary {
        account_id: package.account_id,
        namespace: package.namespace,
        mode: package.mode,
        authorization: package.authorization,
        credential_expires_at: credential.expires_at_unix_seconds(),
    })
}

fn derive_key(password: &[u8], salt: &[u8; 16]) -> Zeroizing<[u8; 32]> {
    let mut out = Zeroizing::new([0u8; 32]);
    pbkdf2_hmac::<Sha256>(password, salt, KDF_ROUNDS, out.as_mut());
    out
}

fn random_id() -> [u8; 16] {
    let mut value = [0u8; 16];
    OsRng
        .try_fill_bytes(&mut value)
        .expect("OS randomness unavailable");
    value
}
fn decode_fixed<const N: usize>(value: &str) -> Result<[u8; N]> {
    let bytes = STANDARD.decode(value).map_err(|_| Error::Invalid)?;
    bytes.try_into().map_err(|_| Error::Invalid)
}
fn valid_replay_id(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}
fn metadata_aad(package: &Package) -> Result<Vec<u8>> {
    serde_json::to_vec(&(
        "codexone.account-migration.v1",
        package.format,
        &package.account_id,
        &package.namespace,
        package.revision,
        package.credential_version,
        &package.mode,
        &package.authorization,
        package.created_at_epoch,
        package.issued_at,
        package.expires_at,
        &package.replay_id,
        &package.salt,
        &package.nonce,
    ))
    .map_err(|_| Error::Invalid)
}
fn read_password(prompt: &str, password_fd: Option<i32>) -> Result<Zeroizing<Vec<u8>>> {
    if let Some(fd) = password_fd {
        let path = format!("/proc/self/fd/{fd}");
        let file = OpenOptions::new().read(true).open(path)?;
        let mut value = String::new();
        io::BufReader::new(file).read_line(&mut value)?;
        let value = value.trim_end_matches(['\r', '\n']).as_bytes().to_vec();
        if value.is_empty() || value.len() > 1024 {
            return Err(Error::Invalid);
        }
        return Ok(Zeroizing::new(value));
    }
    eprint!("{prompt}");
    io::stderr().flush().map_err(|_| Error::Storage)?;
    let tty = OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NOCTTY)
        .open("/dev/tty")?;
    let fd = tty.as_raw_fd();
    let mut original = unsafe { std::mem::zeroed::<libc::termios>() };
    if unsafe { libc::tcgetattr(fd, &mut original) } != 0 {
        return Err(Error::Storage);
    }
    let mut hidden = original;
    hidden.c_lflag &= !libc::ECHO;
    if unsafe { libc::tcsetattr(fd, libc::TCSAFLUSH, &hidden) } != 0 {
        return Err(Error::Storage);
    }
    let _restore = TtyEchoGuard { fd, original };
    let mut value = String::new();
    io::BufReader::new(tty).read_line(&mut value)?;
    eprintln!();
    let value = value.trim_end_matches(['\r', '\n']).as_bytes().to_vec();
    if value.is_empty() || value.len() > 1024 {
        return Err(Error::Invalid);
    }
    Ok(Zeroizing::new(value))
}

struct TtyEchoGuard {
    fd: i32,
    original: libc::termios,
}
impl Drop for TtyEchoGuard {
    fn drop(&mut self) {
        unsafe { libc::tcsetattr(self.fd, libc::TCSAFLUSH, &self.original) };
    }
}

fn confirm(prompt: &str) -> Result<bool> {
    eprint!("{prompt}");
    io::stderr().flush().map_err(|_| Error::Storage)?;
    let mut value = String::new();
    io::stdin().read_line(&mut value)?;
    Ok(value.trim() == "yes")
}

#[cfg(test)]
mod tests {
    use super::*;
    use codexone_storage::{AccountCredential, AccountCredentialContext, Database};
    use rusqlite::params;
    use tempfile::tempdir;

    fn package() -> Package {
        Package {
            format: FORMAT,
            account_id: "synthetic-account".into(),
            namespace: "synthetic-namespace".into(),
            revision: 3,
            credential_version: 1,
            mode: "enabled".into(),
            authorization: "ready".into(),
            created_at_epoch: 1_700_000_000,
            issued_at: 1_700_000_100,
            expires_at: 1_700_086_500,
            replay_id: "0123456789abcdef0123456789abcdef".into(),
            salt: STANDARD.encode([7u8; 16]),
            nonce: STANDARD.encode([8u8; 12]),
            ciphertext: String::new(),
        }
    }

    #[test]
    fn replay_id_requires_exact_hex_bytes() {
        assert!(valid_replay_id("0123456789abcdef0123456789abcdef"));
        assert!(!valid_replay_id("0123456789abcdef"));
        assert!(!valid_replay_id("0123456789abcdef0123456789abcdegf"));
    }

    #[test]
    fn authenticated_metadata_rejects_mutation_and_wrong_password() {
        let package = package();
        let aad = metadata_aad(&package).unwrap();
        let key = derive_key(b"synthetic-password", &[7u8; 16]);
        let cipher = Aes256Gcm::new((&*key).into());
        let mut body = b"synthetic credential payload".to_vec();
        let tag = cipher
            .encrypt_in_place_detached(Nonce::from_slice(&[8u8; 12]), &aad, &mut body)
            .unwrap();
        let mut changed = package;
        changed.mode = "disabled".into();
        let changed_aad = metadata_aad(&changed).unwrap();
        assert!(
            cipher
                .decrypt_in_place_detached(
                    Nonce::from_slice(&[8u8; 12]),
                    &changed_aad,
                    &mut body,
                    &tag
                )
                .is_err()
        );
        let wrong = derive_key(b"wrong-password", &[7u8; 16]);
        let wrong_cipher = Aes256Gcm::new((&*wrong).into());
        assert!(
            wrong_cipher
                .decrypt_in_place_detached(Nonce::from_slice(&[8u8; 12]), &aad, &mut body, &tag)
                .is_err()
        );
    }

    #[test]
    fn synthetic_export_import_rewraps_and_preserves_source() {
        let workspace = tempdir().unwrap();
        let source_path = workspace.path().join("source.sqlite");
        let target_path = workspace.path().join("target.sqlite");
        let wrong_target_path = workspace.path().join("wrong.sqlite");
        let corrupt_target_path = workspace.path().join("corrupt.sqlite");
        let replay_target_path = workspace.path().join("replay.sqlite");
        let package_path = workspace.path().join("account.pkg");
        let corrupt_package_path = workspace.path().join("corrupt.pkg");
        let cipher = AccountCredentialCipher::from_hex(&"ab".repeat(32), &[]).unwrap();
        let account = AccountCredential::new(
            "synthetic-access".into(),
            "synthetic-refresh".into(),
            Some("synthetic-id".into()),
            2_000_000_000,
        )
        .unwrap();
        let context =
            AccountCredentialContext::new("synthetic-account", "synthetic-namespace", 1).unwrap();
        let original_envelope = cipher.seal(&account, &context).unwrap();
        let source = Database::open_or_create(&source_path).unwrap();
        source
            .connection()
            .execute(
                "INSERT INTO accounts(id,namespace,revision,credential_version,mode,authorization,sealed_credential,refresh_intent,created_at_epoch)
                 VALUES(?1,?2,1,1,'enabled','ready',?3,NULL,1700000000)",
                params!["synthetic-account", "synthetic-namespace", original_envelope],
            )
            .unwrap();
        drop(source);

        export_with_password(
            &source_path,
            "synthetic-account",
            &package_path,
            &cipher,
            b"synthetic-password",
        )
        .unwrap();
        for path in [
            &target_path,
            &wrong_target_path,
            &corrupt_target_path,
            &replay_target_path,
        ] {
            drop(Database::open_or_create(path).unwrap());
        }
        let source_check = Database::open_for_credential_maintenance(&source_path).unwrap();
        let source_envelope: String = source_check
            .connection()
            .query_row(
                "SELECT sealed_credential FROM accounts WHERE id='synthetic-account'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(source_envelope, original_envelope);
        drop(source_check);

        let imported = import_with_password(
            &target_path,
            &package_path,
            &cipher,
            b"synthetic-password",
            false,
        )
        .unwrap();
        assert_eq!(imported.account_id, "synthetic-account");
        let target = Database::open_for_credential_maintenance(&target_path).unwrap();
        let imported_envelope: String = target
            .connection()
            .query_row(
                "SELECT sealed_credential FROM accounts WHERE id='synthetic-account'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let imported_credential = cipher.open(&imported_envelope, &context).unwrap();
        assert_eq!(imported_credential.access_token(), "synthetic-access");
        let audit_count: i64 = target
            .connection()
            .query_row(
                "SELECT COUNT(*) FROM maintenance_events WHERE action='account_import'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(audit_count, 1);
        drop(target);
        assert!(matches!(
            import_with_password(
                &target_path,
                &package_path,
                &cipher,
                b"synthetic-password",
                false,
            ),
            Err(Error::Conflict)
        ));
        let target_after_duplicate =
            Database::open_for_credential_maintenance(&target_path).unwrap();
        let duplicate_account_count: i64 = target_after_duplicate
            .connection()
            .query_row("SELECT COUNT(*) FROM accounts", [], |row| row.get(0))
            .unwrap();
        let duplicate_audit_count: i64 = target_after_duplicate
            .connection()
            .query_row(
                "SELECT COUNT(*) FROM maintenance_events WHERE action='account_import'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(duplicate_account_count, 1);
        assert_eq!(duplicate_audit_count, 1);
        drop(target_after_duplicate);
        let package: Package =
            serde_json::from_slice(&std::fs::read(&package_path).unwrap()).unwrap();
        let replay_db = Database::open_for_credential_maintenance(&replay_target_path).unwrap();
        replay_db
            .connection()
            .execute(
                "INSERT INTO maintenance_events(action,record_json,at_epoch) VALUES('account_import',?1,1700000000)",
                [format!("{{\"replayId\":\"{}\"}}", package.replay_id)],
            )
            .unwrap();
        let replayed: bool = replay_db
            .connection()
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM maintenance_events WHERE action='account_import' AND json_extract(record_json,'$.replayId')=?1)",
                [&package.replay_id],
                |row| row.get(0),
            )
            .unwrap();
        assert!(replayed);
        drop(replay_db);
        assert!(matches!(
            import_with_password(
                &replay_target_path,
                &package_path,
                &cipher,
                b"synthetic-password",
                false,
            ),
            Err(Error::Conflict)
        ));

        assert!(matches!(
            import_with_password(
                &wrong_target_path,
                &package_path,
                &cipher,
                b"wrong-password",
                false,
            ),
            Err(Error::Credential)
        ));
        let wrong_target = Database::open_for_credential_maintenance(&wrong_target_path).unwrap();
        let wrong_count: i64 = wrong_target
            .connection()
            .query_row("SELECT COUNT(*) FROM accounts", [], |row| row.get(0))
            .unwrap();
        assert_eq!(wrong_count, 0);
        drop(wrong_target);

        std::fs::copy(&package_path, &corrupt_package_path).unwrap();
        let mut corrupt: Package =
            serde_json::from_slice(&std::fs::read(&corrupt_package_path).unwrap()).unwrap();
        corrupt.ciphertext.replace_range(0..1, "A");
        std::fs::write(&corrupt_package_path, serde_json::to_vec(&corrupt).unwrap()).unwrap();
        assert!(matches!(
            import_with_password(
                &corrupt_target_path,
                &corrupt_package_path,
                &cipher,
                b"synthetic-password",
                false,
            ),
            Err(Error::Credential) | Err(Error::Invalid)
        ));
        let corrupt_target =
            Database::open_for_credential_maintenance(&corrupt_target_path).unwrap();
        let corrupt_count: i64 = corrupt_target
            .connection()
            .query_row("SELECT COUNT(*) FROM accounts", [], |row| row.get(0))
            .unwrap();
        assert_eq!(corrupt_count, 0);
    }
}
