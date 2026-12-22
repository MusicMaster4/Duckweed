//! Detect whether a shell still has child processes running.
//!
//! Used to warn before closing a pane/tab/window when a command is mid-flight.
//! Direct children of the shell PID are enough: nested process trees still show
//! up as at least one direct child of the shell.

use std::collections::{HashMap, HashSet};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProcessInfo {
    pub pid: u32,
    pub ppid: u32,
    pub name: String,
}

/// True when `pid` currently has one or more direct child processes.
#[cfg(test)]
pub fn has_child_processes(pid: u32) -> bool {
    parents_with_children(&[pid]).contains(&pid)
}

/// Return the requested parent PIDs that currently own at least one child.
///
/// Busy state is sampled for every terminal at once. This matters on Windows,
/// where taking the process snapshot is most of the cost; one monitor tick must
/// not take one system-wide snapshot per pane.
pub fn parents_with_children(pids: &[u32]) -> HashSet<u32> {
    let wanted: HashSet<u32> = pids.iter().copied().filter(|pid| *pid != 0).collect();
    if wanted.is_empty() {
        return HashSet::new();
    }
    platform_parents_with_children(&wanted)
}

/// One process-table snapshot for features that need full descendant ownership.
///
/// Keeping this beside the busy probe means Ports can attribute listeners to a
/// Duckweed terminal or agent without adding another process-table dependency.
pub fn process_snapshot() -> Vec<ProcessInfo> {
    platform_process_snapshot()
}

/// What the Processes tool shows beyond a name: how a process was started
/// and when. Either can be missing for a process this user may not inspect.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ProcessDetails {
    pub command: Option<String>,
    /// Milliseconds since the Unix epoch.
    pub started_at: Option<u64>,
    /// Monotonic CPU and I/O sample, compared only within one process lifetime.
    pub activity: Option<u64>,
}

/// Long enough to tell two dev servers apart, short enough to stay a label.
const MAX_COMMAND_CHARS: usize = 600;

/// Command line and start time for a handful of known processes.
///
/// This is deliberately not part of `process_snapshot`: reading a command line
/// opens the process, which is only worth doing for the few rows on screen.
pub fn process_details(pids: &[u32]) -> HashMap<u32, ProcessDetails> {
    let mut details = platform_process_details(pids);
    for entry in details.values_mut() {
        entry.command = entry
            .command
            .take()
            .map(|command| command.split_whitespace().collect::<Vec<_>>().join(" "))
            .filter(|command| !command.is_empty())
            .map(|command| command.chars().take(MAX_COMMAND_CHARS).collect());
    }
    details
}

/// Windows keeps the original parent's numeric PID even after it exits.
/// Only inspect candidate links, and only once per PID in this snapshot.
#[cfg(any(windows, test))]
pub fn check_parent_times(
    mut created: impl FnMut(u32) -> Option<u64>,
) -> impl FnMut(u32, u32) -> bool {
    let mut times = HashMap::new();
    move |parent, child| {
        let parent = *times.entry(parent).or_insert_with(|| created(parent));
        let child = *times.entry(child).or_insert_with(|| created(child));
        // Keep the process table's link when either timestamp is unavailable.
        !matches!((parent, child), (Some(p), Some(c)) if c < p)
    }
}

#[cfg(windows)]
pub fn parent_check() -> impl FnMut(u32, u32) -> bool {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

    check_parent_times(|pid| unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let time = process_times(handle).map(|(created, _)| created);
        CloseHandle(handle);
        time
    })
}

#[cfg(not(windows))]
pub fn parent_check() -> impl FnMut(u32, u32) -> bool {
    |_, _| true
}

#[cfg(windows)]
fn process_times(handle: windows_sys::Win32::Foundation::HANDLE) -> Option<(u64, u64)> {
    use std::mem::zeroed;
    use windows_sys::Win32::System::Threading::GetProcessTimes;

    unsafe {
        let mut created = zeroed();
        let mut exited = zeroed();
        let mut kernel = zeroed();
        let mut user = zeroed();
        if GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) == 0 {
            return None;
        }
        let ticks = |time: windows_sys::Win32::Foundation::FILETIME| {
            (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime)
        };
        Some((ticks(created), ticks(kernel) + ticks(user)))
    }
}

#[cfg(windows)]
fn platform_process_details(pids: &[u32]) -> HashMap<u32, ProcessDetails> {
    use std::ffi::c_void;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::Threading::{
        GetProcessIoCounters, OpenProcess, IO_COUNTERS, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    // The documented way to read another process's command line without
    // walking its memory. Available since Windows 8.1.
    #[link(name = "ntdll")]
    extern "system" {
        fn NtQueryInformationProcess(
            process: HANDLE,
            class: u32,
            information: *mut c_void,
            length: u32,
            return_length: *mut u32,
        ) -> i32;
    }
    const PROCESS_COMMAND_LINE_INFORMATION: u32 = 60;
    /// 100 ns intervals between 1601 and 1970.
    const UNIX_EPOCH_AS_FILETIME: u64 = 116_444_736_000_000_000;

    #[repr(C)]
    struct UnicodeString {
        length: u16,
        maximum_length: u16,
        buffer: *const u16,
    }

    // A command line tops out at 32,767 UTF-16 units. `u64` storage keeps the
    // leading UNICODE_STRING, which holds a pointer, correctly aligned.
    let mut scratch = vec![0u64; (size_of::<UnicodeString>() + 2 * 32_768).div_ceil(8)];
    let mut details = HashMap::new();
    for &pid in pids {
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                continue;
            }
            let mut entry = ProcessDetails::default();

            let mut written = 0u32;
            let status = NtQueryInformationProcess(
                handle,
                PROCESS_COMMAND_LINE_INFORMATION,
                scratch.as_mut_ptr().cast(),
                (scratch.len() * 8) as u32,
                &mut written,
            );
            if status >= 0 {
                let text = &*(scratch.as_ptr() as *const UnicodeString);
                if !text.buffer.is_null() {
                    let units =
                        std::slice::from_raw_parts(text.buffer, usize::from(text.length) / 2);
                    entry.command = Some(String::from_utf16_lossy(units));
                }
            }

            if let Some((created, cpu)) = process_times(handle) {
                entry.started_at = created.checked_sub(UNIX_EPOCH_AS_FILETIME).map(|t| t / 10_000);
                let mut io: IO_COUNTERS = std::mem::zeroed();
                if GetProcessIoCounters(handle, &mut io) != 0 {
                    entry.activity = Some(cpu + io.ReadOperationCount + io.WriteOperationCount);
                }
            }
            CloseHandle(handle);
            details.insert(pid, entry);
        }
    }
    details
}

#[cfg(all(unix, not(target_os = "macos")))]
fn platform_process_details(pids: &[u32]) -> HashMap<u32, ProcessDetails> {
    use std::time::UNIX_EPOCH;

    pids.iter()
        .map(|&pid| {
            let dir = format!("/proc/{pid}");
            let command = std::fs::read(format!("{dir}/cmdline")).ok().map(|raw| {
                String::from_utf8_lossy(&raw)
                    .split('\0')
                    .filter(|part| !part.is_empty())
                    .collect::<Vec<_>>()
                    .join(" ")
            });
            // The kernel creates the directory with the process.
            let started_at = std::fs::metadata(&dir)
                .and_then(|meta| meta.modified())
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|elapsed| elapsed.as_millis() as u64);
            (pid, ProcessDetails { command, started_at, activity: None })
        })
        .collect()
}

#[cfg(target_os = "macos")]
fn platform_process_details(pids: &[u32]) -> HashMap<u32, ProcessDetails> {
    use std::time::{SystemTime, UNIX_EPOCH};

    if pids.is_empty() {
        return HashMap::new();
    }
    let list = pids.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
    let Some(output) = std::process::Command::new("ps")
        .args(["-o", "pid=,etime=,command=", "-p", &list])
        .output()
        .ok()
    else {
        return HashMap::new();
    };
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0);
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| {
            let mut fields = line.split_whitespace();
            let pid = fields.next()?.parse().ok()?;
            let started_at = parse_elapsed(fields.next()?).map(|secs| now.saturating_sub(secs * 1000));
            let command = fields.collect::<Vec<_>>().join(" ");
            Some((pid, ProcessDetails { command: Some(command), started_at, activity: None }))
        })
        .collect()
}

/// `ps` elapsed time: `[[dd-]hh:]mm:ss`, in seconds.
#[cfg(any(target_os = "macos", test))]
fn parse_elapsed(value: &str) -> Option<u64> {
    let (days, clock) = match value.split_once('-') {
        Some((days, clock)) => (days.parse::<u64>().ok()?, clock),
        None => (0, value),
    };
    let mut seconds = 0u64;
    for part in clock.split(':') {
        seconds = seconds * 60 + part.parse::<u64>().ok()?;
    }
    Some(days * 86_400 + seconds)
}

#[cfg(windows)]
fn platform_parents_with_children(wanted: &HashSet<u32>) -> HashSet<u32> {
    use std::mem::{size_of, zeroed};
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };

    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE {
            return HashSet::new();
        }

        let mut entry: PROCESSENTRY32W = zeroed();
        entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;

        let mut found = HashSet::new();
        let mut valid_parent = parent_check();
        if Process32FirstW(snap, &mut entry) != 0 {
            loop {
                if wanted.contains(&entry.th32ParentProcessID)
                    && !found.contains(&entry.th32ParentProcessID)
                    && valid_parent(entry.th32ParentProcessID, entry.th32ProcessID)
                {
                    found.insert(entry.th32ParentProcessID);
                    if found.len() == wanted.len() {
                        break;
                    }
                }
                if Process32NextW(snap, &mut entry) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snap);
        found
    }
}

#[cfg(windows)]
fn platform_process_snapshot() -> Vec<ProcessInfo> {
    use std::mem::{size_of, zeroed};
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };

    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE {
            return Vec::new();
        }

        let mut entry: PROCESSENTRY32W = zeroed();
        entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
        let mut processes = Vec::new();
        if Process32FirstW(snap, &mut entry) != 0 {
            loop {
                let end = entry
                    .szExeFile
                    .iter()
                    .position(|unit| *unit == 0)
                    .unwrap_or(entry.szExeFile.len());
                processes.push(ProcessInfo {
                    pid: entry.th32ProcessID,
                    ppid: entry.th32ParentProcessID,
                    name: String::from_utf16_lossy(&entry.szExeFile[..end]),
                });
                if Process32NextW(snap, &mut entry) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snap);
        processes
    }
}

/// Linux: walk `/proc` and look for processes whose parent is `pid`.
#[cfg(all(unix, not(target_os = "macos")))]
fn platform_parents_with_children(wanted: &HashSet<u32>) -> HashSet<u32> {
    let mut found = HashSet::new();
    let Ok(dir) = std::fs::read_dir("/proc") else {
        return found;
    };
    for entry in dir.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if !name.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        let Ok(stat) = std::fs::read_to_string(entry.path().join("stat")) else {
            continue;
        };
        if let Some(ppid) = parse_ppid(&stat) {
            if wanted.contains(&ppid) {
                found.insert(ppid);
                if found.len() == wanted.len() {
                    break;
                }
            }
        }
    }
    found
}

#[cfg(all(unix, not(target_os = "macos")))]
fn platform_process_snapshot() -> Vec<ProcessInfo> {
    let mut processes = Vec::new();
    let Ok(dir) = std::fs::read_dir("/proc") else {
        return processes;
    };
    for entry in dir.flatten() {
        let name = entry.file_name();
        let Some(pid) = name.to_str().and_then(|value| value.parse::<u32>().ok()) else {
            continue;
        };
        let Ok(stat) = std::fs::read_to_string(entry.path().join("stat")) else {
            continue;
        };
        let Some(ppid) = parse_ppid(&stat) else {
            continue;
        };
        let process_name = stat
            .find('(')
            .zip(stat.rfind(')'))
            .and_then(|(start, end)| stat.get(start + 1..end))
            .unwrap_or("")
            .to_string();
        processes.push(ProcessInfo {
            pid,
            ppid,
            name: process_name,
        });
    }
    processes
}

/// macOS has no `/proc`; one `ps` call is still cheaper than one `pgrep` per PTY.
#[cfg(target_os = "macos")]
fn platform_parents_with_children(wanted: &HashSet<u32>) -> HashSet<u32> {
    std::process::Command::new("ps")
        .args(["-Ao", "ppid="])
        .output()
        .ok()
        .filter(|out| out.status.success())
        .map(|out| {
            String::from_utf8_lossy(&out.stdout)
                .lines()
                .filter_map(|line| line.trim().parse::<u32>().ok())
                .filter(|pid| wanted.contains(pid))
                .collect()
        })
        .unwrap_or_default()
}

#[cfg(target_os = "macos")]
fn platform_process_snapshot() -> Vec<ProcessInfo> {
    let Some(output) = std::process::Command::new("ps")
        .args(["-Ao", "pid=,ppid=,comm="])
        .output()
        .ok()
        .filter(|out| out.status.success())
    else {
        return Vec::new();
    };
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| {
            let mut fields = line.split_whitespace();
            let pid = fields.next()?.parse().ok()?;
            let ppid = fields.next()?.parse().ok()?;
            let name = fields.collect::<Vec<_>>().join(" ");
            Some(ProcessInfo { pid, ppid, name })
        })
        .collect()
}

/// Parse the parent pid from a Linux `/proc/<pid>/stat` line.
/// Format: `pid (comm) state ppid ...` — `comm` may contain spaces and parens.
#[cfg(all(unix, not(target_os = "macos")))]
fn parse_ppid(stat: &str) -> Option<u32> {
    let close = stat.rfind(')')?;
    let after = stat.get(close + 2..)?;
    // after: "state ppid ..."
    let mut parts = after.split_whitespace();
    let _state = parts.next()?;
    parts.next()?.parse().ok()
}

#[cfg(test)]
mod tests {
    #[test]
    fn empty_pid_set_is_empty() {
        assert!(super::parents_with_children(&[]).is_empty());
        assert!(!super::has_child_processes(0));
    }

    #[test]
    fn details_describe_the_current_process() {
        let pid = std::process::id();
        let details = super::process_details(&[pid, 0]);
        let own = details.get(&pid).expect("the test runner can inspect itself");
        let command = own.command.as_deref().unwrap_or_default();
        assert!(!command.is_empty() && command.chars().count() <= super::MAX_COMMAND_CHARS);
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        #[cfg(windows)]
        assert!(own.activity.is_some());
        let started = own.started_at.expect("a start time");
        // Started before now, and not in some other epoch.
        assert!(started <= now && now - started < 24 * 60 * 60 * 1000);
    }

    #[test]
    fn elapsed_time_accepts_every_ps_shape() {
        assert_eq!(super::parse_elapsed("00:07"), Some(7));
        assert_eq!(super::parse_elapsed("01:02:03"), Some(3723));
        assert_eq!(super::parse_elapsed("2-00:00:01"), Some(172_801));
        assert_eq!(super::parse_elapsed("soon"), None);
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    #[test]
    fn parse_ppid_handles_spaces_in_comm() {
        let line = "123 (my process) S 456 789 0 0";
        assert_eq!(super::parse_ppid(line), Some(456));
    }
}
