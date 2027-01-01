//! Explicit Windows CI test. Only the child-supplied HWND is a UIA search root.
use super::*;
use std::os::windows::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::time::Instant;
use windows::core::VARIANT;
use windows::Win32::System::Threading::CREATE_NO_WINDOW;
use windows::Win32::UI::Accessibility::{TreeScope_Descendants, UIA_NamePropertyId};

struct Fixture(Child);
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn check_owner(hwnd: HWND, pid: u32) {
    let mut owner = 0;
    assert_ne!(
        unsafe { GetWindowThreadProcessId(hwnd, Some(&mut owner)) },
        0
    );
    assert_eq!(owner, pid);
}

fn check_rows(rows: &[WatchRow]) {
    let found: Vec<_> = rows
        .iter()
        .map(|r| {
            (
                r.name.as_str(),
                r.subtitle.as_str(),
                r.selected,
                r.unread_count,
                r.has_unread_dot,
            )
        })
        .collect();
    assert_eq!(
        found,
        [
            ("Alpha", "North", true, 0, false),
            ("Beta", "East", false, 2, false),
            ("Gamma", "West", false, 0, true),
        ]
    );
}

fn inspect(pid: u32, hwnd: HWND) {
    check_owner(hwnd, pid);
    let _com = ComGuard::init().unwrap();
    let uia: IUIAutomation =
        unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).unwrap() };
    let root = unsafe { uia.ElementFromHandle(hwnd) }.unwrap();
    assert_eq!(unsafe { root.CurrentNativeWindowHandle() }.unwrap(), hwnd);
    assert_eq!(unsafe { root.CurrentProcessId() }.unwrap() as u32, pid);
    assert_eq!(name_of(&root), "EchoRelay layout fixture");
    let frame = rect_of(&root).unwrap();
    let list = find_chat_list_container(&uia, &root, frame).expect("fixture sidebar");
    let normal = parse_chat_rows(&uia, &list, frame, 3);
    assert_eq!(normal.len(), 3);
    let previews: Vec<_> = normal
        .iter()
        .map(|r| (r.preview.as_str(), r.unread_count))
        .collect();
    assert_eq!(previews, [("1", 0), ("1", 2), ("Preview", 0)]);
    assert!(normal.iter().all(|r| !r.archive_unread_uncertain));
    let watch = watch_sidebar_rows(&uia, &list, frame, 3);
    check_rows(&watch);
    check_rows(&sidebar_metadata(&uia, &list, frame, 3, true).expect("strict sidebar metadata"));
    for (a, b) in normal.iter().zip(&watch) {
        assert_eq!(
            (&a.name, &a.subtitle, a.selected, a.has_unread_dot),
            (&b.name, &b.subtitle, b.selected, b.has_unread_dot)
        );
    }
    assert_eq!(
        read_chat_header(&uia, &root, frame, Some(&list), true),
        "Alpha"
    );
    assert!(watch_composer(&uia, &root, frame, &list) == WatchComposer::Draft);
    let pane = message_pane(&uia, &root, frame, Some(&list), true).expect("unique message list");
    let mut bottom = BottomCheck::default();
    let (messages, partial) =
        parse_messages(&uia, &pane, frame, "Alpha", 20, false, true, &mut bottom)
            .unwrap_or_else(|| panic!("message proof failed: {:?}", bottom.issue));
    assert!(
        !partial && bottom.confirm(&uia, &root, frame, &list),
        "bottom: {:?}",
        bottom.issue
    );
    let bubbles: Vec<_> = messages
        .iter()
        .map(|m| (m.direction.as_str(), m.text.as_str()))
        .collect();
    assert_eq!(bubbles, [("inbound", "Incoming"), ("outbound", "Outgoing")]);

    // Invoke only the fixture's own minimize control. Never switch focus or send input.
    unsafe {
        let label = VARIANT::from("Minimize fixture");
        let condition = uia
            .CreatePropertyCondition(UIA_NamePropertyId, &label)
            .unwrap();
        let button = root.FindFirst(TreeScope_Descendants, &condition).unwrap();
        assert_eq!(button.CurrentProcessId().unwrap() as u32, pid);
        assert_eq!(control_type_of(&button), UIA_ButtonControlTypeId.0);
        let invoke: IUIAutomationInvokePattern =
            button.GetCurrentPatternAs(UIA_InvokePatternId).unwrap();
        check_owner(hwnd, pid);
        invoke.Invoke().unwrap();
    }
    let deadline = Instant::now() + Duration::from_secs(3);
    while !unsafe { IsIconic(hwnd) }.as_bool() {
        assert!(Instant::now() < deadline, "fixture failed to minimize");
        std::thread::sleep(Duration::from_millis(25));
    }
    check_owner(hwnd, pid);
    // A minimized WPF provider may stop exposing geometry. Never reuse visible rows.
    let metadata = rect_of(&root)
        .and_then(|area| {
            let side = find_chat_list_container(&uia, &root, area)?;
            Some(watch_sidebar_rows(&uia, &side, area, 3))
        })
        .filter(|rows| !rows.is_empty());
    if let Some(rows) = &metadata {
        check_rows(rows);
    }
    let snapshot = minimized_watch_snapshot("fixture", metadata);
    assert_eq!(snapshot["observe_only"], true);
    assert_eq!(snapshot["window_minimized"], true);
    let rows = snapshot["chats"].as_array().unwrap();
    assert_eq!(snapshot["chat_list_found"], !rows.is_empty());
    eprintln!("minimized fixture: {} metadata rows", rows.len());
    for row in rows {
        assert_eq!(row.as_object().unwrap().len(), 5);
        assert!(row.get("preview").is_none());
    }
    assert!(
        unsafe { IsIconic(hwnd) }.as_bool(),
        "metadata inspection restored the fixture"
    );
}

#[test]
#[ignore = "opens an isolated WPF test window"]
fn wpf_window_smoke() {
    let exe = std::path::PathBuf::from(std::env::var_os("SystemRoot").unwrap())
        .join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    let mut fixture = Fixture(
        Command::new(exe)
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-STA",
                "-Command",
                include_str!("window_smoke.ps1"),
            ])
            .creation_flags(CREATE_NO_WINDOW.0)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()
            .expect("start fixture"),
    );
    let pid = fixture.0.id();
    let stdout = fixture.0.stdout.take().unwrap();
    // Bound startup, redirected I/O and provider calls, including a hung COM server.
    let (done, wait) = mpsc::channel();
    let worker = std::thread::spawn(move || {
        let line = io::BufReader::new(stdout)
            .lines()
            .next()
            .expect("fixture startup")
            .unwrap();
        let (reported, handle) = line.split_once(' ').expect("expected PID and HWND");
        assert_eq!(reported.parse::<u32>().unwrap(), pid);
        let address = handle.parse::<isize>().unwrap();
        assert_ne!(address, 0);
        inspect(pid, HWND(address as *mut _));
        let _ = done.send(());
    });
    if wait.recv_timeout(Duration::from_secs(20)) == Err(mpsc::RecvTimeoutError::Timeout) {
        panic!("isolated WPF smoke test exceeded 20 seconds");
    }
    worker.join().unwrap();
}
