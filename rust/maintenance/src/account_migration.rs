use std::fs::OpenOptions;
use std::io::{self, Read, Write};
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
    let password = read_password("Migration password: ")?;
    let key = derive_key(&password, &salt);
    let cipher = Aes256Gcm::new((&*key).into());
    let mut plaintext = Zeroizing::new(credential.migration_bytes()?);
    let aad = format!(
        "codexone.account-migration.v1|{}|{}|{}",
        row.0, row.1, row.3
    );
    let tag = cipher
        .encrypt_in_place_detached(Nonce::from_slice(&nonce), aad.as_bytes(), &mut plaintext)
        .map_err(|_| Error::Credential)?;
    let mut combined = Vec::with_capacity(plaintext.len() + tag.len());
    combined.extend_from_slice(&plaintext);
    combined.extend_from_slice(&tag);
    let package = Package {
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
        ciphertext: STANDARD.encode(combined),
    };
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
) -> Result<Summary> {
    let metadata = source.metadata()?;
    if metadata.mode() & 0o077 != 0 {
        return Err(Error::Invalid);
    }
    let mut data = Vec::new();
    OpenOptions::new()
        .read(true)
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
        || package.replay_id.len() != 32
    {
        return Err(Error::Invalid);
    }
    let salt = decode_fixed::<16>(&package.salt)?;
    let nonce = decode_fixed::<12>(&package.nonce)?;
    let password = read_password("Migration password: ")?;
    let key = derive_key(&password, &salt);
    let cipher = Aes256Gcm::new((&*key).into());
    let mut combined = STANDARD
        .decode(&package.ciphertext)
        .map_err(|_| Error::Invalid)?;
    if combined.len() < 16 {
        return Err(Error::Invalid);
    }
    let tag = combined.split_off(combined.len() - 16);
    let aad = format!(
        "codexone.account-migration.v1|{}|{}|{}",
        package.account_id, package.namespace, package.credential_version
    );
    cipher
        .decrypt_in_place_detached(
            Nonce::from_slice(&nonce),
            aad.as_bytes(),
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
    if !confirm("Type 'yes' to import this account: ")? {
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
fn read_password(prompt: &str) -> Result<Zeroizing<Vec<u8>>> {
    eprint!("{prompt}");
    io::stderr().flush().map_err(|_| Error::Storage)?;
    let mut value = String::new();
    io::stdin().read_line(&mut value)?;
    let value = value.trim_end_matches(['\r', '\n']).as_bytes().to_vec();
    if value.is_empty() || value.len() > 1024 {
        return Err(Error::Invalid);
    }
    Ok(Zeroizing::new(value))
}

fn confirm(prompt: &str) -> Result<bool> {
    eprint!("{prompt}");
    io::stderr().flush().map_err(|_| Error::Storage)?;
    let mut value = String::new();
    io::stdin().read_line(&mut value)?;
    Ok(value.trim() == "yes")
}
