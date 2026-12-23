//! Windows counters for the isolated WebView example and its descendants.
//! No process names, command lines or unrelated memory counters are recorded.
use std::{
    collections::{BTreeMap, BTreeSet},
    io,
    mem::size_of,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
};
use windows_sys::Win32::{
    Foundation::{FILETIME, INVALID_HANDLE_VALUE},
    System::{
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
            TH32CS_SNAPPROCESS,
        },
        ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS_EX},
        Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
    },
};

fn members() -> io::Result<BTreeSet<u32>> {
    // SAFETY: this read-only snapshot has no borrowed data. OwnedHandle closes
    // the successful handle, and dwSize describes the writable entry buffer.
    let mut parents = Vec::new();
    unsafe {
        let handle = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if handle == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        let snapshot = OwnedHandle::from_raw_handle(handle);
        let mut entry = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        if Process32FirstW(snapshot.as_raw_handle(), &mut entry) == 0 {
            return Err(io::Error::last_os_error());
        }
        loop {
            let end = entry
                .szExeFile
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(entry.szExeFile.len());
            if String::from_utf16_lossy(&entry.szExeFile[..end])
                .eq_ignore_ascii_case("msedgewebview2.exe")
            {
                parents.push((entry.th32ProcessID, entry.th32ParentProcessID));
            }
            if Process32NextW(snapshot.as_raw_handle(), &mut entry) == 0 {
                break;
            }
        }
    }
    // Root at the test application, excluding the timing launcher, other
    // WebViews and unrelated build processes running on the same machine.
    let mut group = BTreeSet::from([std::process::id()]);
    loop {
        let count = group.len();
        for &(child, parent) in &parents {
            if group.contains(&parent) {
                group.insert(child);
            }
        }
        if group.len() == count {
            break;
        }
    }
    if group.len() < 2 {
        return Err(io::Error::other("missing WebView child processes"));
    }
    Ok(group)
}

fn query(pid: u32) -> io::Result<OwnedHandle> {
    // SAFETY: query-only, non-inheritable process handle, owned on success.
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process.is_null() {
            return Err(io::Error::last_os_error());
        }
        Ok(OwnedHandle::from_raw_handle(process))
    }
}

pub(super) fn private_bytes(stage: &str) -> io::Result<u64> {
    let ids = members()?;
    let mut native = 0;
    let mut webview = 0;
    for &pid in &ids {
        let process = query(pid)?;
        let mut memory = PROCESS_MEMORY_COUNTERS_EX {
            cb: size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32,
            ..Default::default()
        };
        // SAFETY: the extended structure has the PROCESS_MEMORY_COUNTERS
        // prefix. The API receives the full size including PrivateUsage.
        let ok = unsafe {
            K32GetProcessMemoryInfo(
                process.as_raw_handle(),
                std::ptr::from_mut(&mut memory).cast(),
                memory.cb,
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        if pid == std::process::id() {
            native = memory.PrivateUsage as u64;
        } else {
            webview += memory.PrivateUsage as u64;
        }
    }
    println!(
        "JD-lifecycle {stage} processes={} native_private={native} webview_private={webview} total_private={}",
        ids.len(), native + webview
    );
    Ok(native + webview)
}

fn ticks(time: FILETIME) -> u64 {
    (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime)
}

/// Keep handles to include CPU consumed by workers that exit during idle.
#[derive(Default)]
pub(super) struct Cpu(BTreeMap<u32, OwnedHandle>);

impl Cpu {
    pub(super) fn seconds(&mut self) -> io::Result<[f64; 2]> {
        for pid in members()? {
            if let std::collections::btree_map::Entry::Vacant(slot) = self.0.entry(pid) {
                slot.insert(query(pid)?);
            }
        }
        let mut total = [0; 2];
        for (&pid, handle) in &self.0 {
            let [mut start, mut end, mut kernel, mut user] = [FILETIME::default(); 4];
            // SAFETY: the handle remains open and all four outputs are
            // distinct, valid FILETIME buffers for this synchronous call.
            let ok = unsafe {
                GetProcessTimes(
                    handle.as_raw_handle(),
                    &mut start,
                    &mut end,
                    &mut kernel,
                    &mut user,
                )
            };
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }
            total[usize::from(pid != std::process::id())] += ticks(kernel) + ticks(user);
        }
        Ok(total.map(|ticks| ticks as f64 / 10_000_000.0))
    }
}
