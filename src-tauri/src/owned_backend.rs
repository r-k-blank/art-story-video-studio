//! Kernel ownership of the backend and its actual descendants. A Windows job
//! cannot adopt unrelated processes when their parent PID has been reused.
use std::{io, process::{Child, Command}};

pub struct OwnedBackend {
    child: Child,
    #[cfg(windows)]
    job: std::os::windows::io::OwnedHandle,
}

impl OwnedBackend {
    pub fn spawn(command: &mut Command) -> io::Result<Self> {
        #[cfg(windows)]
        {
            use std::os::windows::{io::{AsRawHandle, FromRawHandle, OwnedHandle}, process::CommandExt};
            use windows_sys::Win32::System::{JobObjects::*, Threading::{CREATE_NO_WINDOW, CREATE_SUSPENDED}};
            // Assignment happens before Node can create even its first worker.
            command.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
            let mut child = command.spawn()?;
            let enrolled = (|| -> io::Result<OwnedHandle> {
                let raw_job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
                if raw_job.is_null() { return Err(io::Error::last_os_error()); }
                let job = unsafe { OwnedHandle::from_raw_handle(raw_job) };
                let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
                limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                if unsafe { SetInformationJobObject(job.as_raw_handle(), JobObjectExtendedLimitInformation,
                    &limits as *const _ as *const _, std::mem::size_of_val(&limits) as u32) } == 0 {
                    return Err(io::Error::last_os_error());
                }
                if unsafe { AssignProcessToJobObject(job.as_raw_handle(), child.as_raw_handle()) } == 0 {
                    return Err(io::Error::last_os_error());
                }
                resume_owned_child(&child)?;
                Ok(job)
            })();
            match enrolled {
                Ok(job) => Ok(Self { child, job }),
                Err(error) => {
                    // This exact, still-owned suspended process has no children.
                    let _ = child.kill(); let _ = child.wait();
                    Err(error)
                }
            }
        }
        #[cfg(not(windows))]
        { command.spawn().map(|child| Self { child }) }
    }

    pub fn stop(&mut self) {
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            // The kernel stores membership. Do not reconstruct a tree from
            // ParentProcessId, registry PIDs, or taskkill /T.
            unsafe { windows_sys::Win32::System::JobObjects::TerminateJobObject(self.job.as_raw_handle(), 1); }
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[cfg(windows)]
fn resume_owned_child(child: &Child) -> io::Result<()> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::{Foundation::INVALID_HANDLE_VALUE,
        System::{Diagnostics::ToolHelp::*, Threading::{OpenThread, ResumeThread, THREAD_SUSPEND_RESUME}}};
    // Rust's main_thread_handle API remains unstable. The suspended process has
    // exactly one thread, and its retained Child handle prevents PID reuse.
    let raw_snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) };
    if raw_snapshot == INVALID_HANDLE_VALUE { return Err(io::Error::last_os_error()); }
    let snapshot = unsafe { OwnedHandle::from_raw_handle(raw_snapshot) };
    let mut entry: THREADENTRY32 = unsafe { std::mem::zeroed() };
    entry.dwSize = std::mem::size_of_val(&entry) as u32;
    let mut found = unsafe { Thread32First(snapshot.as_raw_handle(), &mut entry) };
    while found != 0 {
        if entry.th32OwnerProcessID == child.id() {
            let raw_thread = unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID) };
            if raw_thread.is_null() { return Err(io::Error::last_os_error()); }
            let thread = unsafe { OwnedHandle::from_raw_handle(raw_thread) };
            if unsafe { ResumeThread(thread.as_raw_handle()) } == u32::MAX { return Err(io::Error::last_os_error()); }
            return Ok(());
        }
        found = unsafe { Thread32Next(snapshot.as_raw_handle(), &mut entry) };
    }
    Err(io::Error::other("The suspended backend thread could not be found."))
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::{os::windows::io::AsRawHandle, process::Stdio, thread, time::{Duration, Instant}};
    use windows_sys::Win32::System::JobObjects::*;

    fn process_count(process: &OwnedBackend) -> u32 {
        let mut accounting: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { std::mem::zeroed() };
        assert_ne!(unsafe { QueryInformationJobObject(process.job.as_raw_handle(), JobObjectBasicAccountingInformation,
            &mut accounting as *mut _ as *mut _, std::mem::size_of_val(&accounting) as u32, std::ptr::null_mut()) }, 0);
        accounting.ActiveProcesses
    }

    #[test]
    fn kernel_job_stops_real_descendants_and_preserves_independent_siblings() {
        let mut sibling_command = Command::new("cmd.exe");
        sibling_command.args(["/D", "/C", "ping -n 60 127.0.0.1 > nul"])
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        let mut sibling = OwnedBackend::spawn(&mut sibling_command).expect("independent sibling job");
        let mut owned_command = Command::new("cmd.exe");
        owned_command.args(["/D", "/C", "ping -n 60 127.0.0.1 > nul"])
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        let mut owned = OwnedBackend::spawn(&mut owned_command).expect("kernel-owned backend");
        let deadline = Instant::now() + Duration::from_secs(5);
        while process_count(&owned) < 2 && Instant::now() < deadline { thread::sleep(Duration::from_millis(20)); }
        let descendants_were_enrolled = process_count(&owned) >= 2;
        owned.stop();
        while process_count(&owned) != 0 && Instant::now() < deadline { thread::sleep(Duration::from_millis(20)); }
        let remaining = process_count(&owned);
        let sibling_survived = sibling.child.try_wait().expect("sibling status").is_none();
        sibling.stop();
        assert!(descendants_were_enrolled, "cmd and its ping child must share the kernel job");
        assert_eq!(remaining, 0, "all actual descendants stopped");
        assert!(sibling_survived, "an independent service must outlive backend shutdown");
    }
}
