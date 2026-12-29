//! Independent bounded file, Git and SQLite owners with workspace mutation ordering.
use dev_doc_core::creation::{CreateDirectory, CreatedDirectory, CreationContext};
use dev_doc_core::documents::FileSelection;
use dev_doc_core::workspace::{WorkspaceError, WorkspaceLocation, WorkspaceSnapshot, Workspaces};
use std::{
    collections::{HashMap, VecDeque},
    io,
    path::PathBuf,
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};
use tokio::sync::oneshot;

pub(crate) mod cancellation;
mod rules;

/// Authorized workspace work routed by its blocking responsibility.
pub(super) enum Operation {
    SkillSettings {
        name: String,
        update: Option<(u32, String)>,
    },
    Solution {
        directory: String,
        path: String,
        project: String,
        action: dev_doc_core::solution::Inspection,
    },
    ReplaceRequirement {
        directory: String,
        branch: String,
        expected_project_path: String,
        update: Box<dev_doc_core::documents::RequirementUpdate>,
    },
    PutRequirement {
        directory: String,
        branch: String,
        expected_project_path: String,
        part: String,
        base64: String,
    },
    PutImage {
        directory: String,
        path: String,
        expected_project_path: String,
        base64: String,
    },
    ReadImage {
        directory: String,
        path: String,
        expected_project_path: String,
        source: String,
    },
    Rules {
        directory: String,
        path: String,
        expected_project_path: String,
        change: Box<dev_doc_protocol::http::RuleChange>,
    },
    ChangeEntry {
        directory: String,
        path: String,
        expected_project_path: String,
        change: dev_doc_core::documents::EntryChange,
    },
    ListFiles(String),
    ReadFile {
        directory: String,
        path: String,
        expected_project_path: String,
    },
    WriteFile {
        directory: String,
        path: String,
        text: String,
        expected_text: Option<String>,
        expected_branch: Option<String>,
        expected_project_path: String,
    },
    CreationContext,
    Create(CreateDirectory),
    InspectSource {
        head: String,
        source: String,
    },
    Inspect,
    Set(String),
    Resolve(String),
}
/// Domain results converted to wire replies by the runtime entry point.
pub(super) enum Value {
    SkillSettings(dev_doc_core::workspace::SkillSettings),
    RequirementStored(String),
    ImageStored(String),
    Image(String, String),
    EntryChanged(String),
    Files(Vec<dev_doc_core::documents::DocumentFile>),
    Rules(Box<dev_doc_protocol::http::WorkspaceReply>),
    File(String),
    Context(Box<CreationContext>),
    Created(CreatedDirectory),
    Snapshot(WorkspaceSnapshot),
    Resolved(PathBuf),
}
/// Host-authorized workspace operation and its HTTP waiter's result channel.
pub(super) struct Request {
    /// Stable workspace identity for settings lookup, not the HTTP request/cancellation ID.
    pub(super) id: String,
    pub(super) workspace: PathBuf,
    pub(super) operation: Operation,
    pub(super) cancelled: Arc<AtomicBool>,
    pub(super) queued: Instant,
    pub(super) reply: oneshot::Sender<Result<Value, WorkspaceError>>,
}

/// Each queue has one executor and at most 32 waiting requests.
const CAPACITY: usize = 32;
const DEFERRED_RETRY_DELAY: Duration = Duration::from_millis(2);
type WorkspaceLocks = Arc<Mutex<HashMap<PathBuf, Weak<Mutex<()>>>>>;

/// Admission and shutdown are shared by all queue owners.
pub(super) struct Queues {
    files: Queue,
    git: Queue,
    stopping: Arc<AtomicBool>,
}

impl Queues {
    /// Admit without blocking; success means queued, not executed or committed.
    ///
    /// # Errors
    /// Return `Err(())` when stopping, at capacity or disconnected; no work is admitted.
    pub(super) fn try_send(&self, request: Request) -> Result<(), ()> {
        if self.stopping.load(Ordering::Acquire) {
            return Err(());
        }
        let queue = match request.operation {
            Operation::CreationContext
            | Operation::Solution { .. }
            | Operation::ReplaceRequirement { .. }
            | Operation::PutRequirement { .. }
            | Operation::Create(_)
            | Operation::InspectSource { .. }
            | Operation::WriteFile {
                expected_branch: Some(_),
                ..
            } => &self.git,
            _ => &self.files,
        };
        if queue
            .admitted
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |count| {
                (count < CAPACITY + 1).then_some(count + 1)
            })
            .is_err()
        {
            return Err(());
        }
        let permit = Permit(queue.admitted.clone());
        queue
            .sender
            .try_send(Envelope {
                request,
                _permit: permit,
            })
            .map_err(|_| ())
    }

    /// Close admission and signal executors to drain/cancel. The supervisor must still be joined.
    pub(super) fn stop(&self) {
        self.stopping.store(true, Ordering::Release);
    }
}

struct Queue {
    sender: mpsc::SyncSender<Envelope>,
    admitted: Arc<AtomicUsize>,
}

struct Permit(Arc<AtomicUsize>);
impl Drop for Permit {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}
struct Envelope {
    request: Request,
    _permit: Permit,
}

enum Setting {
    Skill {
        id: String,
        root: PathBuf,
        name: String,
        update: Option<(u32, String)>,
        reply: mpsc::SyncSender<Result<dev_doc_core::workspace::SkillSettings, WorkspaceError>>,
    },
    Track(String),
    Read {
        id: String,
        root: PathBuf,
        reply: mpsc::SyncSender<Result<(String, PathBuf), WorkspaceError>>,
    },
    Write {
        id: String,
        root: PathBuf,
        value: String,
        reply: mpsc::SyncSender<Result<(), WorkspaceError>>,
    },
}

/// Admission handle, joinable supervisor and initialization result, in that order.
/// Initialization acknowledges SQLite and executor setup, not HTTP listener readiness.
pub(super) type Started = (
    Queues,
    thread::JoinHandle<Result<(), WorkspaceError>>,
    oneshot::Receiver<Result<(), String>>,
);

/// SQLite owns its connection and only processes short database commands. It never waits
/// for a workspace guard or another executor. Joining the supervisor joins all three owners.
pub(super) fn start(database: PathBuf) -> Started {
    start_with_locks(database, Arc::new(Mutex::new(HashMap::new())))
}

fn start_with_locks(database: PathBuf, locks: WorkspaceLocks) -> Started {
    let (files, file_work) = mpsc::sync_channel(CAPACITY);
    let (git, git_work) = mpsc::sync_channel(CAPACITY);
    let (settings, setting_work) = mpsc::sync_channel(CAPACITY);
    let (ready, initialized) = oneshot::channel();
    let stopping = Arc::new(AtomicBool::new(false));
    let shutdown = stopping.clone();
    let owner = thread::spawn(move || {
        let mut service = match Workspaces::open(&database) {
            Ok(service) => service,
            Err(error) => {
                let _ = ready.send(Err(error.to_string()));
                return Err(error);
            }
        };
        let file_owner = execute_queue(
            "files",
            file_work,
            settings.clone(),
            locks.clone(),
            shutdown.clone(),
        );
        let git_owner = execute_queue("git", git_work, settings, locks, shutdown);
        let _ = ready.send(Ok(()));
        while let Ok(command) = setting_work.recv() {
            match command {
                Setting::Skill {
                    id,
                    root,
                    name,
                    update,
                    reply,
                } => {
                    let _ = reply.send(service.skill_settings(&id, &root, &name, update));
                }
                Setting::Track(key) => {
                    if service.track_requirement(&key).is_err() {
                        eprintln!("DevDoc: could not index the saved requirement");
                    }
                }
                Setting::Read { id, root, reply } => {
                    let _ = reply.send(
                        service
                            .project_path(&id, &root)
                            .map(|path| (path, database.clone())),
                    );
                }
                Setting::Write {
                    id,
                    root,
                    value,
                    reply,
                } => {
                    let _ = reply.send(service.store_project_path(&id, &root, &value));
                }
            }
        }
        let files = file_owner
            .join()
            .map_err(|_| io::Error::other("file executor failed"));
        let git = git_owner
            .join()
            .map_err(|_| io::Error::other("Git executor failed"));
        files?;
        git?;
        Ok(())
    });
    (
        Queues {
            files: Queue {
                sender: files,
                admitted: Arc::new(AtomicUsize::new(0)),
            },
            git: Queue {
                sender: git,
                admitted: Arc::new(AtomicUsize::new(0)),
            },
            stopping,
        },
        owner,
        initialized,
    )
}

fn execute_queue(
    name: &'static str,
    work: mpsc::Receiver<Envelope>,
    settings: mpsc::SyncSender<Setting>,
    locks: WorkspaceLocks,
    stopping: Arc<AtomicBool>,
) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let mut pending = VecDeque::<Envelope>::new();
        let mut disconnected = false;
        loop {
            if pending.is_empty() {
                match work.recv() {
                    Ok(item) => pending.push_back(item),
                    Err(_) => break,
                }
            } else if !disconnected {
                match work.try_recv() {
                    Ok(item) => pending.push_back(item),
                    Err(mpsc::TryRecvError::Disconnected) => disconnected = true,
                    Err(mpsc::TryRecvError::Empty) => {}
                }
            }
            let Some(item) = pending.pop_front() else {
                continue;
            };
            // Preserve admission order for aliases of the same canonical workspace when
            // deferred items rotate past requests belonging to other workspaces.
            let identity = std::fs::canonicalize(&item.request.workspace).ok();
            if pending.iter().any(|earlier| {
                earlier.request.queued < item.request.queued
                    && identity.is_some()
                    && std::fs::canonicalize(&earlier.request.workspace).ok() == identity
            }) {
                pending.push_back(item);
                thread::sleep(DEFERRED_RETRY_DELAY);
                continue;
            }
            let request = &item.request;
            let cancelled = || {
                request.reply.is_closed()
                    || request.cancelled.load(Ordering::Acquire)
                    || stopping.load(Ordering::Acquire)
            };
            let started = Instant::now();
            let result = execute(request, &settings, &locks, &cancelled);
            match result {
                Ok(None) => {
                    pending.push_back(item);
                    // A busy workspace is deferred, allowing other workspaces through.
                    thread::sleep(DEFERRED_RETRY_DELAY);
                }
                result => {
                    eprintln!(
                        "dev-doc queue={name} wait_ms={} execution_ms={} cancelled={}",
                        started.duration_since(request.queued).as_millis(),
                        started.elapsed().as_millis(),
                        cancelled()
                    );
                    let value = result.and_then(|value| {
                        value.ok_or_else(|| io::Error::other("missing execution result").into())
                    });
                    let _ = item.request.reply.send(value);
                }
            }
        }
    })
}

fn execute(
    request: &Request,
    settings: &mpsc::SyncSender<Setting>,
    locks: &WorkspaceLocks,
    cancelled: &impl Fn() -> bool,
) -> Result<Option<Value>, WorkspaceError> {
    check_cancelled(cancelled)?;
    let root = dev_doc_core::adapters::filesystem::workspace_root(&request.workspace)?;
    let guard = {
        let mut locks = locks
            .lock()
            .map_err(|_| io::Error::other("workspace guards poisoned"))?;
        locks.retain(|_, value| value.strong_count() != 0);
        if let Some(lock) = locks.get(&root).and_then(Weak::upgrade) {
            lock
        } else {
            let lock = Arc::new(Mutex::new(()));
            locks.insert(root.clone(), Arc::downgrade(&lock));
            lock
        }
    };
    // Defer instead of occupying the only executor while another queue owns this workspace.
    let _owned = match guard.try_lock() {
        Ok(owned) => owned,
        Err(std::sync::TryLockError::WouldBlock) => return Ok(None),
        Err(std::sync::TryLockError::Poisoned(_)) => {
            return Err(io::Error::other("workspace guard poisoned").into());
        }
    };
    execute_locked(request, settings, root, cancelled).map(Some)
}

fn execute_locked(
    request: &Request,
    settings: &mpsc::SyncSender<Setting>,
    root: PathBuf,
    cancelled: &impl Fn() -> bool,
) -> Result<Value, WorkspaceError> {
    if let Operation::SkillSettings { name, update } = &request.operation {
        let (reply, result) = mpsc::sync_channel(1);
        check_cancelled(cancelled)?;
        settings
            .send(Setting::Skill {
                id: request.id.clone(),
                root,
                name: name.clone(),
                update: update.clone(),
                reply,
            })
            .map_err(|_| io::Error::other("settings executor closed"))?;
        return result
            .recv()
            .map_err(|_| io::Error::other("settings executor closed"))?
            .map(Value::SkillSettings);
    }
    let (reply, result) = mpsc::sync_channel(1);
    settings
        .send(Setting::Read {
            id: request.id.clone(),
            root: root.clone(),
            reply,
        })
        .map_err(|_| io::Error::other("settings executor closed"))?;
    let (project, database) = result
        .recv()
        .map_err(|_| io::Error::other("settings executor closed"))??;
    check_cancelled(cancelled)?;
    let location =
        WorkspaceLocation::new(root.clone(), project)?.with_profile(&database, &request.id)?;
    let result = match &request.operation {
        Operation::Solution {
            directory,
            path,
            project,
            action,
        } => {
            use dev_doc_core::solution::ResultData as D;
            use dev_doc_protocol::http::WorkspaceReply as W;
            let value = location.solution(
                FileSelection {
                    path,
                    directory,
                    project_path: project,
                },
                action,
                cancelled,
            )?;
            Ok(Value::Rules(Box::new(match value {
                D::Baseline {
                    branch,
                    head,
                    version,
                    matched,
                    exists,
                    roots,
                } => W::SolutionBaseline {
                    branch,
                    head,
                    version,
                    matched,
                    exists,
                    roots,
                },
                D::Files(paths) => W::SolutionFiles { paths },
                D::Source(text) => W::SolutionSource { text },
                D::Saved => W::SolutionSaved,
            })))
        }
        Operation::ReplaceRequirement {
            directory,
            branch,
            expected_project_path,
            update,
        } => location
            .replace_requirement(expected_project_path, directory, branch, update, cancelled)
            .map(Value::RequirementStored),
        Operation::PutRequirement {
            directory,
            branch,
            expected_project_path,
            part,
            base64,
        } => location
            .put_requirement(
                expected_project_path,
                directory,
                branch,
                part,
                base64,
                cancelled,
            )
            .map(Value::RequirementStored),
        Operation::PutImage {
            directory,
            path,
            expected_project_path,
            base64,
        } => location
            .put_image(
                FileSelection {
                    project_path: expected_project_path,
                    directory,
                    path,
                },
                base64,
            )
            .map(Value::ImageStored),
        Operation::ReadImage {
            directory,
            path,
            expected_project_path,
            source,
        } => location
            .read_image(
                FileSelection {
                    project_path: expected_project_path,
                    directory,
                    path,
                },
                source,
            )
            .map(|(base64, mime)| Value::Image(base64, mime)),
        Operation::Rules {
            directory,
            path,
            expected_project_path,
            change,
        } => rules::execute(
            &location,
            &database,
            &request.id,
            FileSelection {
                project_path: expected_project_path,
                directory,
                path,
            },
            change,
            cancelled,
        ),
        Operation::ChangeEntry {
            directory,
            path,
            expected_project_path,
            change,
        } => {
            location.change_entry(
                FileSelection {
                    project_path: expected_project_path,
                    directory,
                    path,
                },
                change,
                cancelled,
            )?;
            Ok(Value::EntryChanged(path.clone()))
        }
        Operation::ListFiles(directory) => location.list_files(directory).map(Value::Files),
        Operation::ReadFile {
            directory,
            path,
            expected_project_path,
        } => location
            .read_file(FileSelection {
                project_path: expected_project_path,
                directory,
                path,
            })
            .map(Value::File),
        Operation::WriteFile {
            directory,
            path,
            text,
            expected_text,
            expected_branch,
            expected_project_path,
        } => location
            .save_file(
                FileSelection {
                    project_path: expected_project_path,
                    directory,
                    path,
                },
                text,
                expected_text.as_deref(),
                expected_branch.as_deref(),
                cancelled,
            )
            .map(Value::File),
        Operation::CreationContext => location
            .creation_context_cancellable(cancelled)
            .map(Box::new)
            .map(Value::Context),
        Operation::InspectSource { head, source } => {
            let selected = source.split_once('/').map_or(".", |(root, _)| root);
            location
                .source_at(head, &[selected.to_owned()], source, cancelled)
                .map(Value::File)
        }
        Operation::Create(input) => location
            .create_directory_cancellable(input, cancelled)
            .map(Value::Created),
        Operation::SkillSettings { .. } => return Err(WorkspaceError::InvalidPath),
        Operation::Inspect => location.inspect().map(Value::Snapshot),
        Operation::Resolve(value) => location.resolve_directory(value).map(Value::Resolved),
        Operation::Set(value) => {
            let snapshot = WorkspaceLocation::new(root.clone(), value.clone())?
                .with_profile(&database, &request.id)?
                .inspect()?;
            check_cancelled(cancelled)?;
            let (reply, result) = mpsc::sync_channel(1);
            settings
                .send(Setting::Write {
                    id: request.id.clone(),
                    root,
                    value: snapshot.project_path.clone(),
                    reply,
                })
                .map_err(|_| io::Error::other("settings executor closed"))?;
            result
                .recv()
                .map_err(|_| io::Error::other("settings executor closed"))??;
            Ok(Value::Snapshot(snapshot))
        }
    }?;
    // Index only successful writes. A secondary index failure must never replay a file write.
    let saved = match (&request.operation, &result) {
        (
            Operation::Rules {
                directory,
                path,
                change,
                ..
            },
            Value::Rules(_),
        ) if !matches!(
            change.as_ref(),
            dev_doc_protocol::http::RuleChange::Read
                | dev_doc_protocol::http::RuleChange::Display { .. }
        ) =>
        {
            Some((directory, path))
        }
        (Operation::ReplaceRequirement { directory, .. }, Value::RequirementStored(path)) => {
            Some((directory, path))
        }
        (
            Operation::PutRequirement {
                directory, part, ..
            },
            Value::RequirementStored(path),
        ) if part == "body" => Some((directory, path)),
        (
            Operation::Solution {
                directory, path, ..
            },
            Value::Rules(reply),
        ) if matches!(
            reply.as_ref(),
            dev_doc_protocol::http::WorkspaceReply::SolutionSaved
        ) =>
        {
            Some((directory, path))
        }
        (
            Operation::WriteFile {
                directory,
                path,
                text,
                expected_text,
                ..
            },
            Value::File(_),
        ) if expected_text.as_ref() != Some(text) => Some((directory, path)),
        _ => None,
    };
    if let Some((directory, path)) = saved
        && let Ok(key) = location.saved_requirement_key(&request.id, directory, path)
        && settings.send(Setting::Track(key)).is_err()
    {
        eprintln!("DevDoc: requirement index unavailable after write");
    }
    Ok(result)
}

fn check_cancelled(cancelled: &impl Fn() -> bool) -> Result<(), WorkspaceError> {
    if cancelled() {
        Err(WorkspaceError::Cancelled)
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::error::Error;

    fn request(
        root: PathBuf,
        operation: Operation,
    ) -> (Request, oneshot::Receiver<Result<Value, WorkspaceError>>) {
        let (reply, result) = oneshot::channel();
        (
            Request {
                id: "workspace".into(),
                workspace: root,
                operation,
                reply,
                cancelled: Arc::new(AtomicBool::new(false)),
                queued: Instant::now(),
            },
            result,
        )
    }

    async fn receive(
        result: oneshot::Receiver<Result<Value, WorkspaceError>>,
    ) -> Result<Value, Box<dyn Error>> {
        Ok(tokio::time::timeout(Duration::from_secs(3), result).await???)
    }

    #[tokio::test]
    #[allow(
        clippy::await_holding_lock,
        reason = "The test deliberately holds a competing workspace guard across requests"
    )]
    async fn busy_workspace_does_not_block_others_and_cancelled_set_never_runs()
    -> Result<(), Box<dyn Error>> {
        let temp = tempfile::tempdir()?;
        let a = temp.path().join("a");
        let b = temp.path().join("b");
        std::fs::create_dir_all(a.join("docs/guide"))?;
        std::fs::create_dir_all(b.join("docs/guide"))?;
        let a = std::fs::canonicalize(a)?;
        let locks = Arc::new(Mutex::new(HashMap::new()));
        let lock = Arc::new(Mutex::new(()));
        locks
            .lock()
            .map_err(|_| "poisoned")?
            .insert(a.clone(), Arc::downgrade(&lock));
        let held = lock.lock().map_err(|_| "poisoned")?;
        let (queues, owner, ready) = start_with_locks(temp.path().join("state.sqlite3"), locks);
        ready.await?.map_err(io::Error::other)?;
        let (blocked, blocked_result) = request(a.clone(), Operation::Set("notes".into()));
        let cancelled = blocked.cancelled.clone();
        queues.try_send(blocked).map_err(|()| "queue full")?;
        let (other, result) = request(b, Operation::Inspect);
        queues.try_send(other).map_err(|()| "queue full")?;
        assert!(matches!(receive(result).await?, Value::Snapshot(_)));
        cancelled.store(true, Ordering::Release);
        assert!(matches!(
            tokio::time::timeout(Duration::from_secs(3), blocked_result).await??,
            Err(WorkspaceError::Cancelled)
        ));
        drop(held);
        let (inspect, result) = request(a, Operation::Inspect);
        queues.try_send(inspect).map_err(|()| "queue full")?;
        let Value::Snapshot(snapshot) = receive(result).await? else {
            return Err("wrong reply".into());
        };
        assert_eq!(snapshot.project_path, "docs");
        queues.stop();
        drop(queues);
        owner.join().map_err(|_| "owner failed")??;
        Ok(())
    }

    #[test]
    fn file_and_git_admission_are_independently_bounded() -> Result<(), Box<dyn Error>> {
        let (files, _files) = mpsc::sync_channel(CAPACITY);
        let (git, _git) = mpsc::sync_channel(CAPACITY);
        let queues = Queues {
            files: Queue {
                sender: files,
                admitted: Arc::new(AtomicUsize::new(0)),
            },
            git: Queue {
                sender: git,
                admitted: Arc::new(AtomicUsize::new(0)),
            },
            stopping: Arc::new(AtomicBool::new(false)),
        };
        let mut replies = Vec::new();
        for _ in 0..CAPACITY {
            let (item, reply) = request(PathBuf::new(), Operation::Inspect);
            queues.try_send(item).map_err(|()| "unexpected rejection")?;
            replies.push(reply);
        }
        assert!(
            queues
                .try_send(request(PathBuf::new(), Operation::Inspect).0)
                .is_err()
        );
        assert!(
            queues
                .try_send(request(PathBuf::new(), Operation::CreationContext).0)
                .is_ok()
        );
        assert_eq!(queues.files.admitted.load(Ordering::Acquire), CAPACITY);
        assert_eq!(queues.git.admitted.load(Ordering::Acquire), 1);
        queues.stop();
        assert!(
            queues
                .try_send(request(PathBuf::new(), Operation::CreationContext).0)
                .is_err()
        );
        Ok(())
    }
}
