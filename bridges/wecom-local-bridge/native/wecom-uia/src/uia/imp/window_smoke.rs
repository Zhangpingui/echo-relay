//! Explicit Windows CI test. Only the child-supplied HWND is a UIA search root.
use super::*;
use std::os::windows::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::time::Instant;
use windows::core::VARIANT;
use windows::Win32::System::Threading::CREATE_NO_WINDOW;
use windows::Win32::UI::Accessibility::{
    IUIAutomationWindowPattern, TreeScope_Descendants, UIA_NamePropertyId, UIA_WindowPatternId,
    WindowVisualState_Normal,
};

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

// The fixture supplies its own identity check, so this test never enumerates
// desktop applications, opens WXWork or obtains a production send capability.
// The real guard, UIA field discovery, bubble parser and echo proof are used.
struct FixtureUi<'a> {
    pid: u32,
    hwnd: HWND,
    uia: &'a IUIAutomation,
    root: &'a IUIAutomationElement,
    list: &'a PaneContainer,
    frame: Rect,
    bottom: BottomCheck,
    writes: u32,
    presses: u32,
}

const REPLY: &str = "Echo sample";

impl FixtureUi<'_> {
    fn field(&self) -> IUIAutomationElement {
        find_composer(
            self.uia,
            self.root,
            self.frame,
            Some(self.list),
            ComposerMode::Write,
        )
        .expect("fixture field")
    }

    fn send_button(&self) -> IUIAutomationElement {
        find_send_button(
            self.uia,
            self.root,
            self.frame,
            rect_of(&self.field()).unwrap(),
        )
        .expect("unique fixture button")
    }

    fn invoke(&self, button: &IUIAutomationElement) {
        assert_eq!(control_type_of(button), UIA_ButtonControlTypeId.0);
        assert_eq!(is_enabled_of(button), Some(true));
        unsafe {
            assert_eq!(button.CurrentProcessId().unwrap() as u32, self.pid);
            let action: IUIAutomationInvokePattern =
                button.GetCurrentPatternAs(UIA_InvokePatternId).unwrap();
            check_owner(self.hwnd, self.pid);
            assert!(!IsIconic(self.hwnd).as_bool());
            action.Invoke().unwrap();
        }
    }

    fn fixture_action(&self, label: &str) {
        let button = unsafe {
            let cond = self
                .uia
                .CreatePropertyCondition(UIA_NamePropertyId, &VARIANT::from(label))
                .unwrap();
            self.root.FindFirst(TreeScope_Descendants, &cond).unwrap()
        };
        self.invoke(&button);
    }
}

impl AxControls for FixtureUi<'_> {
    fn may_act(&mut self) -> bool {
        check_owner(self.hwnd, self.pid);
        !unsafe { IsIconic(self.hwnd) }.as_bool() && rect_of(self.root) == Some(self.frame)
    }

    fn selected(&mut self) -> Option<AxTarget> {
        let rows = sidebar_metadata(self.uia, self.list, self.frame, 3, true)?;
        check_rows(&rows);
        Some(AxTarget {
            context: "fixture".into(),
            name: rows[0].name.clone(),
            subtitle: rows[0].subtitle.clone(),
        })
    }

    fn select(&mut self, _: &AxTarget) -> bool {
        panic!("a fixture must never switch chats")
    }
    fn pause(&mut self) {
        std::thread::sleep(Duration::from_millis(75));
    }
    fn composer(&mut self) -> Option<String> {
        value_of(&self.field())
    }
    fn has_button(&mut self) -> bool {
        // Like production, permit a disabled button while the composer is empty.
        self.send_button();
        true
    }

    fn sample(&mut self, target: &AxTarget) -> Option<AxObservation> {
        let header = read_chat_header(self.uia, self.root, self.frame, Some(self.list), true);
        let pane = message_pane(self.uia, self.root, self.frame, Some(self.list), true)
            .expect("unique message list");
        let (messages, partial) = parse_messages(
            self.uia,
            &pane,
            self.frame,
            &target.name,
            20,
            false,
            true,
            &mut self.bottom,
        )
        .unwrap_or_else(|| panic!("message proof failed: {:?}", self.bottom.issue));
        let at_bottom = self
            .bottom
            .confirm(self.uia, self.root, self.frame, self.list);
        assert!(!partial && at_bottom, "bottom: {:?}", self.bottom.issue);
        Some(AxObservation {
            target: target.clone(),
            header,
            at_bottom,
            messages,
            partial,
            scope: ObservationScope::Full,
        })
    }

    fn write(&mut self, text: &str) -> bool {
        assert_eq!(text, REPLY);
        assert_eq!(self.writes, 0);
        let field = self.field();
        assert_eq!(value_of(&field).as_deref(), Some(""));
        assert!(self
            .bottom
            .confirm(self.uia, self.root, self.frame, self.list));
        unsafe {
            assert_eq!(field.CurrentProcessId().unwrap() as u32, self.pid);
            let value: IUIAutomationValuePattern =
                field.GetCurrentPatternAs(UIA_ValuePatternId).unwrap();
            assert!(self.may_act());
            value.SetValue(&BSTR::from(text)).unwrap();
        }
        self.writes += 1;
        true
    }

    fn press(&mut self) -> bool {
        assert_eq!(self.presses, 0);
        assert_eq!(self.composer().as_deref(), Some(REPLY));
        assert!(self
            .bottom
            .confirm(self.uia, self.root, self.frame, self.list));
        self.invoke(&self.send_button());
        self.presses += 1;
        true
    }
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
    let mut ui = FixtureUi {
        pid,
        hwnd,
        uia: &uia,
        root: &root,
        list: &list,
        frame,
        bottom: BottomCheck::default(),
        writes: 0,
        presses: 0,
    };
    let target = ui.selected().unwrap();
    let initial = guarded_read(&mut ui, &target, true, false).unwrap();
    let bubbles: Vec<_> = initial
        .messages
        .iter()
        .map(|m| (m.direction.as_str(), m.text.as_str()))
        .collect();
    assert_eq!(bubbles, [("outbound", "Outgoing"), ("inbound", "Incoming")]);
    let token = initial.tail_token();
    assert!(!token.is_empty());
    let send = |ui: &mut FixtureUi| guarded_send(ui, &target, &token, REPLY, false, true);
    let draft = send(&mut ui);
    assert_eq!(draft.state, "not_attempted");
    assert_eq!(draft.code, "AX_PREWRITE_HOLD");
    assert_eq!(ui.composer().as_deref(), Some("Fixture draft"));
    assert_eq!((ui.writes, ui.presses), (0, 0));
    ui.fixture_action("Reset fixture");
    let reset = Instant::now() + Duration::from_secs(3);
    while ui.composer().as_deref() != Some("") {
        assert!(
            Instant::now() < reset,
            "fixture did not clear its own draft"
        );
        ui.pause();
    }
    let result = send(&mut ui);
    assert_eq!(result.state, "local_visible", "{}", result.code);
    let replay = send(&mut ui);
    assert_eq!(replay.state, "not_attempted");
    assert_eq!(replay.code, "AX_RECHECK_FAILED");
    let after = guarded_read(&mut ui, &target, true, false).unwrap();
    assert!(after.confirms(&initial, REPLY));
    assert_eq!(after.messages.len(), 3);
    assert_eq!((ui.writes, ui.presses), (1, 1));
    assert_eq!(ui.composer().as_deref(), Some(""));
    eprintln!("WPF fixture: draft preserved, one UIA write, one invoke, one local echo, stale replay blocked");
    ui.fixture_action("Minimize fixture");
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
    // Exercise the CLI's refusal before the inner UI guard. This fixture
    // owns a synthetic epoch and never calls production process discovery.
    let until = (LiveControls::now_ms() + 10000.0).to_string();
    let args = [
        "send-verified", &target.name, "--subtitle", &target.subtitle,
        "--context-id", &target.context, "--expected-tail", &token,
        "--deadline-ms", &until, "--current-only",
    ].map(String::from);
    let entry = AxSendResult::minimized_refusal(
        &args,
        Some(&target.context),
        || Some(REPLY.into()),
        |id| {
            check_owner(hwnd, pid);
            id == target.context && unsafe { IsIconic(hwnd) }.as_bool()
        },
        LiveControls::now_ms,
    );
    assert_eq!((entry.state, entry.code), ("not_attempted", "AX_PREWRITE_HOLD"));
    assert!(unsafe { IsIconic(hwnd) }.as_bool());
    let minimized = send(&mut ui);
    assert_eq!(minimized.state, "not_attempted");
    assert_eq!(minimized.code, "AX_PREWRITE_HOLD");
    assert_eq!((ui.writes, ui.presses), (1, 1));
    eprintln!("WPF pre-write holds: user draft, minimized window, stale tail rejected separately");
    // Only the test harness restores its own window, after observing that
    // neither metadata inspection nor the guard unminimized it.
    unsafe {
        let window: IUIAutomationWindowPattern =
            root.GetCurrentPatternAs(UIA_WindowPatternId).unwrap();
        check_owner(hwnd, pid);
        assert!(IsIconic(hwnd).as_bool());
        window
            .SetWindowVisualState(WindowVisualState_Normal)
            .unwrap();
    }
    let normal_deadline = Instant::now() + Duration::from_secs(4);
    while !ui.may_act()
        || message_pane(&uia, &root, frame, Some(&list), true).is_none_or(|p| p.row_count != 4)
    {
        assert!(Instant::now() < normal_deadline, "fixture did not restore");
        ui.pause();
    }
    let recovered = guarded_read(&mut ui, &target, true, false).unwrap();
    assert_eq!(recovered.messages.len(), 4);
    assert_eq!(&recovered.keys()[..3], after.keys().as_slice());
    assert_eq!(recovered.messages[3].direction, "inbound");
    assert_eq!(recovered.messages[3].text, "While minimized");
    assert_ne!(recovered.tail_token(), token);
    assert_eq!(
        guarded_read(&mut ui, &target, true, false).unwrap().keys(),
        recovered.keys()
    );
    let stale = send(&mut ui);
    assert_eq!(stale.state, "not_attempted");
    assert_eq!(stale.code, "AX_RECHECK_FAILED");
    assert_eq!((ui.writes, ui.presses), (1, 1));
    eprintln!("WPF restore: one new incoming bubble, stable second read, no additional write");

    // Crop the last of the four rows, keeping the roster visible. The
    // watch path must notice the height change without reading a bubble.
    let names: Vec<_> = watch
        .iter()
        .map(|r| (r.name.as_str(), r.selected))
        .collect();
    let anchor = || watch_chat_anchor(&uia, &root, frame, &list, &names, "Alpha");
    assert_eq!(anchor(), "ready");
    for expected in ["not_at_bottom", "ready"] {
        ui.fixture_action("Toggle viewport");
        let until = Instant::now() + Duration::from_secs(3);
        while anchor() != expected {
            assert!(
                Instant::now() < until,
                "expected {expected}, saw {}",
                anchor()
            );
            ui.pause();
        }
        check_rows(&watch_sidebar_rows(&uia, &list, frame, 3));
    }
    assert_eq!(
        guarded_read(&mut ui, &target, true, false).unwrap().keys(),
        recovered.keys()
    );
    assert_eq!((ui.writes, ui.presses), (1, 1));
    eprintln!("WPF viewport: clipped end detected, roster preserved, full end restored");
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
    if wait.recv_timeout(Duration::from_secs(45)) == Err(mpsc::RecvTimeoutError::Timeout) {
        panic!("isolated WPF smoke test exceeded 45 seconds");
    }
    worker.join().unwrap();
}
