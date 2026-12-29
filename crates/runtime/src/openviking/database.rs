//! One bounded owner retains the receipt and settings connections until shutdown joins it.
use super::{Failure, ImportError, Result, domain, fail};
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    thread,
};
use tokio::sync::{mpsc, oneshot};
const CAPACITY: usize = 32;
type Work = Box<dyn FnOnce(&mut domain::Imports) + Send>;
pub(super) struct Database {
    sender: Mutex<Option<mpsc::Sender<Work>>>,
    thread: Mutex<Option<thread::JoinHandle<()>>>,
}
impl Database {
    pub(super) async fn open(path: PathBuf) -> Result<Arc<Self>> {
        let (sender, mut receiver) = mpsc::channel::<Work>(CAPACITY);
        let (ready, started) = oneshot::channel();
        let thread = thread::Builder::new()
            .name("devdoc-import-storage".into())
            .spawn(move || {
                let mut storage = match domain::Imports::open(&path).and_then(|mut store| {
                    domain::recover(&mut store)?;
                    Ok(store)
                }) {
                    Ok(store) => {
                        let _ = ready.send(Ok(()));
                        store
                    }
                    Err(error) => {
                        let _ = ready.send(Err(error));
                        return;
                    }
                };
                while let Some(work) = receiver.blocking_recv() {
                    work(&mut storage);
                }
            })
            .map_err(|source| ImportError::Execution {
                operation: "start storage",
                source: Box::new(source),
            })?;
        let owner = Arc::new(Self {
            sender: Mutex::new(Some(sender)),
            thread: Mutex::new(Some(thread)),
        });
        match started.await {
            Ok(Ok(())) => Ok(owner),
            result => {
                owner.close().await?;
                match result {
                    Ok(Err(error)) => Err(error),
                    _ => Err(fail(Failure::Storage)),
                }
            }
        }
    }
    /// Admission is bounded. Cancelling the reply wait cannot undo an accepted transaction.
    pub(super) async fn call<T: Send + 'static>(
        &self,
        work: impl FnOnce(&mut domain::Imports) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let (sender, reply) = oneshot::channel();
        let callback: Work = Box::new(move |store| {
            let _ = sender.send(work(store));
        });
        self.sender
            .lock()
            .map_err(|_| fail(Failure::Storage))?
            .as_ref()
            .ok_or_else(|| fail(Failure::Interrupted))?
            .try_send(callback)
            .map_err(|_| fail(Failure::Busy))?;
        reply.await.map_err(|source| ImportError::Execution {
            operation: "await storage",
            source: Box::new(source),
        })?
    }
    /// Stop admission, drain accepted callbacks and wait for the connection-owning thread.
    pub(super) async fn close(&self) -> Result<()> {
        self.sender
            .lock()
            .map_err(|_| fail(Failure::Storage))?
            .take();
        let handle = self
            .thread
            .lock()
            .map_err(|_| fail(Failure::Storage))?
            .take();
        if let Some(handle) = handle {
            tokio::task::spawn_blocking(move || handle.join().map_err(|_| fail(Failure::Storage)))
                .await
                .map_err(|source| ImportError::Execution {
                    operation: "join storage",
                    source: Box::new(source),
                })??;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn storage_admission_is_bounded_and_close_drains_accepted_work()
    -> std::result::Result<(), Box<dyn std::error::Error>> {
        let temp = tempfile::tempdir()?;
        use std::error::Error;
        let failure = Database::open(temp.path().to_owned())
            .await
            .err()
            .ok_or("expected sqlite directory error")?;
        assert!(failure.source().is_some());
        assert!(super::super::diagnostic("initialize storage", &failure).contains("cause=sqlite"));
        let owner = Database::open(temp.path().join("receipts.sqlite3")).await?;
        let (started, ready) = oneshot::channel();
        let (release, blocked) = std::sync::mpsc::channel();
        let worker = owner.clone();
        let first = tokio::spawn(async move {
            worker
                .call(move |_| {
                    let _ = started.send(());
                    blocked.recv().map_err(|source| ImportError::Execution {
                        operation: "test storage release",
                        source: Box::new(source),
                    })?;
                    Ok(())
                })
                .await
        });
        ready.await?;
        let mut pending = Vec::new();
        for _ in 0..CAPACITY {
            let worker = owner.clone();
            pending.push(tokio::spawn(async move { worker.call(|_| Ok(())).await }));
            tokio::task::yield_now().await;
        }
        assert!(matches!(
            owner.call(|_| Ok(())).await,
            Err(ImportError::Rejected(Failure::Busy))
        ));
        let worker = owner.clone();
        let close = tokio::spawn(async move { worker.close().await });
        tokio::task::yield_now().await;
        assert!(
            !close.is_finished(),
            "close must wait for the accepted write"
        );
        release.send(())?;
        first.await??;
        for request in pending {
            request.await??;
        }
        close.await??;
        assert!(matches!(
            owner.call(|_| Ok(())).await,
            Err(ImportError::Rejected(Failure::Interrupted))
        ));
        Ok(())
    }
}
