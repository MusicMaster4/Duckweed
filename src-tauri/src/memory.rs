//! How much memory the operating system can still hand out.
//!
//! Windows refuses allocations once the commit charge reaches its limit, even
//! while physical RAM is free. Renderers then die as "out of memory", agents
//! stall on startup and Rust aborts on a failed allocation. Recording the
//! headroom is what tells that apart from a leak inside Duckweed.
//!
//! Such a shortage usually ends within a minute or two, when Windows has grown
//! the page file or the program that took the memory is gone. Rust does not
//! wait for that: a refused allocation or thread ends the process, and every
//! agent with it. Everything here that asks for memory waits instead.

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

/// How long to wait for memory before giving up. Long enough for another
/// program to finish or fail, short enough that a leak of our own still ends.
const PATIENCE: Duration = Duration::from_secs(5 * 60);
const FIRST_PAUSE: Duration = Duration::from_millis(10);
const LONGEST_PAUSE: Duration = Duration::from_millis(250);
/// Nothing here needs a single block this large, so a request for one is a
/// mistake that waiting would only hide.
const LARGEST_WAIT_BYTES: usize = 1024 * 1024 * 1024;

/// The longest wait that ended since it was last asked for, in milliseconds.
static WAITED_MS: AtomicU64 = AtomicU64::new(0);

/// Ask again, with growing pauses, until it works or `patience` runs out.
/// Runs inside the allocator, so nothing here may allocate.
fn persist<T>(patience: Duration, mut attempt: impl FnMut() -> Option<T>) -> Option<T> {
    let since = Instant::now();
    let mut pause = FIRST_PAUSE;
    loop {
        std::thread::sleep(pause);
        let result = attempt();
        if result.is_some() || since.elapsed() >= patience {
            WAITED_MS.fetch_max((since.elapsed().as_millis() as u64).max(1), Ordering::Relaxed);
            return result;
        }
        pause = (pause * 2).min(LONGEST_PAUSE);
    }
}

/// How long something had to wait for memory, once per shortage noticed.
pub fn take_wait() -> Option<Duration> {
    match WAITED_MS.swap(0, Ordering::Relaxed) {
        0 => None,
        waited => Some(Duration::from_millis(waited)),
    }
}

/// The system allocator, except that a refused request is made again until
/// the system has memory to give.
pub struct PatientAllocator;

#[cold]
fn allocate_later(size: usize, mut attempt: impl FnMut() -> *mut u8) -> *mut u8 {
    if size > LARGEST_WAIT_BYTES {
        return std::ptr::null_mut();
    }
    persist(PATIENCE, || Some(attempt()).filter(|block| !block.is_null()))
        .unwrap_or(std::ptr::null_mut())
}

// SAFETY: every block comes from `System` and goes back to it with the layout
// it was requested with. A failed `realloc` leaves the old block untouched, so
// repeating the call is sound.
unsafe impl GlobalAlloc for PatientAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let block = System.alloc(layout);
        if !block.is_null() {
            return block;
        }
        allocate_later(layout.size(), || System.alloc(layout))
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        let block = System.alloc_zeroed(layout);
        if !block.is_null() {
            return block;
        }
        allocate_later(layout.size(), || System.alloc_zeroed(layout))
    }

    unsafe fn realloc(&self, old: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        let block = System.realloc(old, layout, size);
        if !block.is_null() {
            return block;
        }
        allocate_later(size, || System.realloc(old, layout, size))
    }

    unsafe fn dealloc(&self, block: *mut u8, layout: Layout) {
        System.dealloc(block, layout);
    }
}

/// A thread's work, kept outside the thread so that a refused thread does not
/// take it along.
struct Work<F>(Arc<Mutex<Option<F>>>);

impl<F> Work<F> {
    fn new(run: F) -> Self {
        Self(Arc::new(Mutex::new(Some(run))))
    }

    fn start<T>(&self) -> std::io::Result<JoinHandle<T>>
    where
        F: FnOnce() -> T + Send + 'static,
        T: Send + 'static,
    {
        let work = Arc::clone(&self.0);
        std::thread::Builder::new().spawn(move || {
            let run = work.lock().unwrap_or_else(|error| error.into_inner()).take();
            run.expect("a thread's work runs once")()
        })
    }
}

/// `std::thread::spawn`, except that it waits for memory instead of panicking.
pub fn spawn<T, F>(run: F) -> JoinHandle<T>
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    let work = Work::new(run);
    work.start()
        .ok()
        .or_else(|| persist(PATIENCE, || work.start().ok()))
        .expect("the system has no memory for another thread")
}

/// Run a blocking job without holding up the async runtime.
///
/// Tokio panics when the system refuses it a thread. While memory is scarce
/// the job gets a thread of its own, which can be asked for again.
pub async fn blocking<T, F>(job: F) -> Result<T, String>
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    if !status().is_some_and(|memory| is_scarce(memory.commit_available_bytes)) {
        return tauri::async_runtime::spawn_blocking(job)
            .await
            .map_err(|error| error.to_string());
    }
    let (done, result) = tokio::sync::oneshot::channel();
    let work = Work::new(move || {
        let _ = done.send(job());
    });
    let since = Instant::now();
    while let Err(error) = work.start() {
        if since.elapsed() >= PATIENCE {
            return Err(error.to_string());
        }
        tokio::time::sleep(LONGEST_PAUSE).await;
    }
    result.await.map_err(|error| error.to_string())
}

/// Close enough to the limit that a new thread may be refused.
fn is_scarce(commit_available: u64) -> bool {
    commit_available < 256 * 1024 * 1024
}

#[derive(serde::Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SystemMemory {
    pub commit_limit_bytes: u64,
    pub commit_available_bytes: u64,
    pub physical_total_bytes: u64,
    pub physical_available_bytes: u64,
    /// New processes and large allocations are likely to fail.
    pub low: bool,
}

#[cfg(any(windows, test))]
const LOW_COMMIT_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// Below 2 GB, or 4% of the limit on machines where that is larger.
#[cfg(any(windows, test))]
fn is_low(commit_limit: u64, commit_available: u64) -> bool {
    commit_available < LOW_COMMIT_BYTES.max(commit_limit / 25)
}

#[cfg(windows)]
pub fn status() -> Option<SystemMemory> {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};

    let mut status: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
    status.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
    if unsafe { GlobalMemoryStatusEx(&mut status) } == 0 {
        return None;
    }
    Some(SystemMemory {
        commit_limit_bytes: status.ullTotalPageFile,
        commit_available_bytes: status.ullAvailPageFile,
        physical_total_bytes: status.ullTotalPhys,
        physical_available_bytes: status.ullAvailPhys,
        low: is_low(status.ullTotalPageFile, status.ullAvailPageFile),
    })
}

#[cfg(not(windows))]
pub fn status() -> Option<SystemMemory> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    const GB: u64 = 1024 * 1024 * 1024;

    #[test]
    fn low_commit_is_absolute_on_small_machines_and_relative_on_large_ones() {
        assert!(is_low(16 * GB, GB));
        assert!(!is_low(16 * GB, 3 * GB));
        assert!(is_low(86 * GB, 3 * GB));
        assert!(!is_low(86 * GB, 4 * GB));
    }

    #[test]
    fn waits_until_the_memory_is_there_and_reports_how_long() {
        let mut refusals = 3;
        let mut block = 0u8;
        let address: *mut u8 = &mut block;
        let got = allocate_later(64, || {
            if refusals == 0 { return address; }
            refusals -= 1;
            std::ptr::null_mut()
        });
        assert_eq!(got, address);
        // 10 + 20 + 40 + 80 ms of pauses.
        assert!(take_wait().unwrap() >= Duration::from_millis(150));
    }

    #[test]
    fn gives_up_when_patience_runs_out_or_the_request_makes_no_sense() {
        let since = Instant::now();
        assert_eq!(persist(Duration::from_millis(50), || None::<()>), None);
        assert!(since.elapsed() < Duration::from_secs(5));
        let mut asked = false;
        let block = allocate_later(LARGEST_WAIT_BYTES + 1, || {
            asked = true;
            std::ptr::null_mut()
        });
        assert!(block.is_null() && !asked);
    }

    #[test]
    fn blocking_jobs_return_their_result() {
        assert_eq!(tauri::async_runtime::block_on(blocking(|| 7)), Ok(7));
        assert_eq!(spawn(|| 7).join().unwrap(), 7);
    }

    /// Uses up its own allowance, set by a job object so that the rest of the
    /// computer is not affected, and gets it back a moment later.
    #[cfg(windows)]
    #[test]
    #[ignore = "started by the test below"]
    fn short_of_memory_helper() {
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_PROCESS_MEMORY,
        };
        use windows_sys::Win32::System::Memory::{
            VirtualAlloc, VirtualFree, MEM_COMMIT, MEM_RELEASE, MEM_RESERVE, PAGE_READWRITE,
        };
        use windows_sys::Win32::System::Threading::GetCurrentProcess;

        // The length of the protocol line that ended the app on 2026-12-25.
        let line = "x".repeat(830_029);
        let work = || {
            let sent = serde_json::to_string(&line).unwrap().len();
            sent + std::thread::Builder::new().spawn(|| 1).map_or(0, |it| it.join().unwrap())
        };
        // Once beforehand, so that the code and stack it needs are in place.
        assert_eq!(work(), line.len() + 3);

        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_PROCESS_MEMORY;
            limits.ProcessMemoryLimit = 256 * 1024 * 1024;
            assert_ne!(SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of_val(&limits) as u32,
            ), 0);
            assert_ne!(AssignProcessToJobObject(job, GetCurrentProcess()), 0);
        }
        let mut taken: Vec<usize> = Vec::with_capacity(64 * 1024);
        let (full, start) = std::sync::mpsc::channel();
        let release = std::thread::spawn(move || {
            let blocks: Vec<usize> = start.recv().unwrap();
            std::thread::sleep(Duration::from_millis(1500));
            for block in &blocks {
                unsafe { VirtualFree(*block as _, 0, MEM_RELEASE) };
            }
        });
        // Like the real one, this leaves room for small requests.
        while taken.len() < taken.capacity() {
            let block = unsafe {
                VirtualAlloc(std::ptr::null(), 256 * 1024, MEM_RESERVE | MEM_COMMIT, PAGE_READWRITE)
            };
            if block.is_null() { break; }
            taken.push(block as usize);
        }
        full.send(taken).unwrap();
        let since = Instant::now();
        assert_eq!(serde_json::to_string(&line).unwrap().len(), line.len() + 2);
        assert!(since.elapsed() >= Duration::from_secs(1), "memory was never short");
        assert_eq!(spawn(|| 1).join().unwrap(), 1);
        release.join().unwrap();
        assert!(take_wait().unwrap() >= Duration::from_secs(1));
    }

    /// 2026-12-25: other programs used up the memory of the whole computer. A
    /// protocol line needed 834 KB, was refused, and Duckweed was gone.
    #[cfg(windows)]
    #[test]
    fn a_passing_shortage_of_memory_does_not_end_the_app() {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "memory::tests::short_of_memory_helper", "--ignored", "--nocapture"])
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{:?}\n{}{}",
            output.status,
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr),
        );
        assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
    }

    #[cfg(windows)]
    #[test]
    fn reports_the_running_system() {
        let memory = status().unwrap();
        assert!(memory.commit_limit_bytes >= memory.commit_available_bytes);
        assert!(memory.physical_total_bytes > 0);
    }
}
