//! Optional same-user local control for an installation's own gateway process.
//! One connection, one operation, no network listener or administrative credentials.
use codexone_execution::{DrainOwner, DrainStatus, ExecutionService};
use std::{
    fs::{self, DirBuilder, File, OpenOptions},
    io::{self, Read, Write},
    os::unix::{
        fs::{DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt},
        net::UnixStream as Client,
    },
    path::{Path, PathBuf},
    process::ExitCode,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{UnixListener, UnixStream},
    time::timeout,
};
use tokio_util::sync::CancellationToken;

const DIRECTORY: &str = "CODEXONE_LOCAL_CONTROL";
const SOCKET: &str = "drain.sock";

fn owner() -> u32 {
    // SAFETY: geteuid takes no pointers and cannot fail.
    unsafe { libc::geteuid() }
}

fn validate(root: &Path) -> io::Result<()> {
    let meta = root.symlink_metadata()?;
    if !root.is_absolute() || !meta.is_dir() || meta.uid() != owner() || meta.mode() & 0o077 != 0 {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}

pub struct LocalControl {
    listener: UnixListener,
    path: PathBuf,
    _lock: File,
}

impl LocalControl {
    pub fn configured() -> io::Result<Option<Self>> {
        std::env::var_os(DIRECTORY)
            .map(|root| Self::bind(Path::new(&root)))
            .transpose()
    }
    fn bind(root: &Path) -> io::Result<Self> {
        if !root.is_absolute() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        if let Err(error) = DirBuilder::new().mode(0o700).create(root)
            && error.kind() != io::ErrorKind::AlreadyExists
        {
            return Err(error);
        }
        validate(root)?;
        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(root.join("owner.lock"))?;
        if !lock.metadata()?.is_file() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        lock.try_lock().map_err(io::Error::from)?;
        let path = root.join(SOCKET);
        match path.symlink_metadata() {
            Ok(meta) if meta.file_type().is_socket() && meta.uid() == owner() => {
                fs::remove_file(&path)?
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            _ => return Err(io::ErrorKind::AlreadyExists.into()),
        }
        Ok(Self {
            listener: UnixListener::bind(&path)?,
            path,
            _lock: lock,
        })
    }

    pub async fn serve(
        self,
        service: ExecutionService,
        stopping: CancellationToken,
    ) -> io::Result<()> {
        loop {
            tokio::select! {
                biased;
                _=stopping.cancelled()=>return Ok(()),
                connection=self.listener.accept()=>{
                    let (mut socket,_)=connection?;
                    let _=timeout(Duration::from_secs(2),answer(&mut socket,&service)).await;
                }
            }
        }
    }
}

impl Drop for LocalControl {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

async fn answer(socket: &mut UnixStream, service: &ExecutionService) -> io::Result<()> {
    if socket.peer_cred()?.uid() != owner() {
        return Ok(());
    }
    let result = match socket.read_u8().await? {
        b'?' => Ok(service.drain_status()),
        b'+' => service.set_drain(DrainOwner::Host, true).await,
        b'-' => service.set_drain(DrainOwner::Host, false).await,
        _ => return Ok(()),
    };
    if let Ok(status) = result {
        socket.write_all(&serde_json::to_vec(&status)?).await?;
    }
    Ok(())
}

pub(crate) fn send(root: &Path, op: u8) -> io::Result<DrainStatus> {
    validate(root)?;
    let mut client = Client::connect(root.join(SOCKET))?;
    client.set_read_timeout(Some(Duration::from_secs(4)))?;
    client.set_write_timeout(Some(Duration::from_secs(1)))?;
    client.write_all(&[op])?;
    let mut bytes = Vec::new();
    client.take(256).read_to_end(&mut bytes)?;
    Ok(serde_json::from_slice(&bytes)?)
}

pub fn command(flag: &str) -> Option<ExitCode> {
    let op = match flag {
        "--drain-status" => b'?',
        "--drain" => b'+',
        "--resume" => b'-',
        _ => return None,
    };
    let status = std::env::var_os(DIRECTORY).and_then(|root| send(Path::new(&root), op).ok());
    Some(if let Some(status) = status {
        println!("{}", serde_json::json!(status));
        ExitCode::SUCCESS
    } else {
        eprintln!(
            "Local maintenance control unavailable. Check the running installation and the drain status."
        );
        ExitCode::FAILURE
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn socket_is_private_exclusive_and_does_not_replace_files() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("private");
        let listener = LocalControl::bind(&root).unwrap();
        assert!(LocalControl::bind(&root).is_err());
        drop(listener);
        assert!(!root.join(SOCKET).exists());
        fs::write(root.join(SOCKET), "synthetic").unwrap();
        assert!(LocalControl::bind(&root).is_err());
        assert_eq!(fs::read_to_string(root.join(SOCKET)).unwrap(), "synthetic");
        let shared = temp.path().join("public");
        fs::create_dir(&shared).unwrap();
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&shared, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(LocalControl::bind(&shared).is_err());
    }
}
