use serde_json::{json, Value};

#[cfg(windows)]
mod imp {
    use super::*;
    use crate::safety::{
        archive_may_select, classify_bubble, guarded_read, guarded_send, header_matches_target,
        image_bubble_side, inline_time_label, is_main_wecom_title, is_time_like_text,
        is_unread_dot, local_digest, readable_composer, readable_wecom_index, sidebar_row_visible,
        standalone_image_allowed, status_reads_window, unique_main_window_index, AxControls,
        AxObservation, AxTarget, MessageTail, ParsedMessage, Rect,
    };
    use crate::win_guard::{
        capture_only_enabled, check_uipi_accessible, current_tick_ms, parent_connected,
        user_idle_and_unlocked,
    };
    use serde::Deserialize;
    use std::collections::{BTreeMap, BTreeSet};
    use std::io::{self, BufRead, Read};
    use std::time::{Duration, SystemTime, UNIX_EPOCH};
    use windows::core::{BSTR, PWSTR};
    use windows::Win32::Foundation::{CloseHandle, BOOL, FILETIME, HWND, LPARAM, MAX_PATH, RECT};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_MULTITHREADED,
    };
    use windows::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationInvokePattern,
        IUIAutomationSelectionItemPattern, IUIAutomationValuePattern, TreeScope_Children,
        UIA_ButtonControlTypeId, UIA_DataGridControlTypeId, UIA_DocumentControlTypeId,
        UIA_EditControlTypeId, UIA_ImageControlTypeId, UIA_InvokePatternId, UIA_ListControlTypeId,
        UIA_SelectionItemPatternId, UIA_TextControlTypeId, UIA_TreeControlTypeId,
        UIA_ValuePatternId,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetForegroundWindow, GetWindowRect, GetWindowTextLengthW, GetWindowTextW,
        GetWindowThreadProcessId, IsIconic, IsWindowVisible,
    };

    struct ComGuard;
    impl ComGuard {
        fn init() -> Result<Self, &'static str> {
            unsafe {
                CoInitializeEx(None, COINIT_MULTITHREADED)
                    .ok()
                    .map_err(|_| "UIA_COM_INIT_FAILED")?;
            }
            Ok(Self)
        }
    }
    impl Drop for ComGuard {
        fn drop(&mut self) {
            unsafe { CoUninitialize() };
        }
    }

    #[derive(Clone, Debug)]
    struct WeComWindowCandidate {
        hwnd: HWND,
        pid: u32,
        exe_path: String,
        creation_time: u64,
        title: String,
        minimized: bool,
        frame: Rect,
    }

    fn query_process_info(pid: u32) -> Option<(String, u64)> {
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
            let mut buf = [0u16; MAX_PATH as usize * 2];
            let mut len = buf.len() as u32;
            let path_ok = QueryFullProcessImageNameW(
                handle,
                PROCESS_NAME_WIN32,
                PWSTR(buf.as_mut_ptr()),
                &mut len,
            )
            .is_ok();
            let mut creation = FILETIME::default();
            let mut exit_t = FILETIME::default();
            let mut kernel = FILETIME::default();
            let mut user = FILETIME::default();
            let time_ok =
                GetProcessTimes(handle, &mut creation, &mut exit_t, &mut kernel, &mut user).is_ok();
            let _ = CloseHandle(handle);
            if !path_ok || !time_ok {
                return None;
            }
            let exe = String::from_utf16_lossy(&buf[..len as usize]);
            let ct = ((creation.dwHighDateTime as u64) << 32) | (creation.dwLowDateTime as u64);
            Some((exe, ct))
        }
    }

    fn is_wxwork_exe(path: &str) -> bool {
        std::path::Path::new(path)
            .file_name()
            .and_then(|n| n.to_str())
            .map(|n| n.eq_ignore_ascii_case("WXWork.exe"))
            .unwrap_or(false)
    }

    struct WxWorkDiscovery {
        visible_windows: Vec<WeComWindowCandidate>,
        all_pids: BTreeSet<u32>,
    }

    fn discover_wxwork() -> WxWorkDiscovery {
        unsafe extern "system" fn callback(hwnd: HWND, lparam: LPARAM) -> BOOL {
            let out = &mut *(lparam.0 as *mut WxWorkDiscovery);
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if pid == 0 {
                return BOOL(1);
            }
            let Some((exe_path, creation_time)) = query_process_info(pid) else {
                return BOOL(1);
            };
            if !is_wxwork_exe(&exe_path) {
                return BOOL(1);
            }
            // Record every WXWork.exe PID (including tray-minimized/hidden windows) so
            // multi-instance safety and running detection stay accurate.
            out.all_pids.insert(pid);
            if !IsWindowVisible(hwnd).as_bool() {
                return BOOL(1);
            }
            let len = GetWindowTextLengthW(hwnd);
            let mut title_buf = vec![0u16; (len.max(0) as usize) + 1];
            let copied = if len > 0 {
                GetWindowTextW(hwnd, &mut title_buf)
            } else {
                0
            };
            let title = String::from_utf16_lossy(&title_buf[..copied.max(0) as usize]);
            let minimized = IsIconic(hwnd).as_bool();
            let mut rect = RECT::default();
            let frame = if GetWindowRect(hwnd, &mut rect).is_ok() {
                Rect::from_ltrb(
                    rect.left as f64,
                    rect.top as f64,
                    rect.right as f64,
                    rect.bottom as f64,
                )
            } else {
                Rect::NULL
            };
            out.visible_windows.push(WeComWindowCandidate {
                hwnd,
                pid,
                exe_path,
                creation_time,
                title,
                minimized,
                frame,
            });
            BOOL(1)
        }

        let mut discovery = WxWorkDiscovery {
            visible_windows: Vec::new(),
            all_pids: BTreeSet::new(),
        };
        unsafe {
            let _ = EnumWindows(Some(callback), LPARAM(&mut discovery as *mut _ as isize));
        }
        discovery
    }

    fn unique_main_wxwork_window(
        candidates: &[WeComWindowCandidate],
        writing: bool,
    ) -> Option<WeComWindowCandidate> {
        let mut by_pid: BTreeMap<u32, Vec<&WeComWindowCandidate>> = BTreeMap::new();
        for c in candidates {
            by_pid.entry(c.pid).or_default().push(c);
        }
        if by_pid.is_empty() {
            return None;
        }
        let pids: Vec<u32> = by_pid.keys().copied().collect();
        let title_lists: Vec<Option<Vec<String>>> = pids
            .iter()
            .map(|pid| {
                Some(
                    by_pid[pid]
                        .iter()
                        .map(|w| w.title.clone())
                        .collect::<Vec<_>>(),
                )
            })
            .collect();
        let pid_idx = readable_wecom_index(&title_lists, writing)?;
        let wins = &by_pid[&pids[pid_idx]];
        let titles: Vec<String> = wins.iter().map(|w| w.title.clone()).collect();
        let win_idx = unique_main_window_index(&titles)?;
        let chosen = wins[win_idx];
        if chosen.frame.is_null_or_empty() {
            return None;
        }
        Some((*chosen).clone())
    }

    fn compute_context_id(win: &WeComWindowCandidate) -> Option<String> {
        if win.minimized || !is_main_wecom_title(&win.title) {
            return None;
        }
        let digest = local_digest(&[vec![
            win.exe_path.to_lowercase(),
            win.pid.to_string(),
            win.creation_time.to_string(),
            (win.hwnd.0 as usize).to_string(),
        ]]);
        if digest.is_empty() {
            None
        } else {
            Some(digest)
        }
    }

    fn rect_of(el: &IUIAutomationElement) -> Option<Rect> {
        let r = unsafe { el.CurrentBoundingRectangle().ok()? };
        let rect = Rect::from_ltrb(r.left as f64, r.top as f64, r.right as f64, r.bottom as f64);
        if rect.is_null_or_empty() {
            None
        } else {
            Some(rect)
        }
    }

    fn name_of(el: &IUIAutomationElement) -> String {
        unsafe { el.CurrentName().map(|b| b.to_string()).unwrap_or_default() }
    }

    fn control_type_of(el: &IUIAutomationElement) -> i32 {
        unsafe { el.CurrentControlType().map(|c| c.0).unwrap_or(0) }
    }

    fn is_enabled_of(el: &IUIAutomationElement) -> Option<bool> {
        unsafe { el.CurrentIsEnabled().ok().map(|b| b.as_bool()) }
    }

    fn value_of(el: &IUIAutomationElement) -> Option<String> {
        let pat: IUIAutomationValuePattern =
            unsafe { el.GetCurrentPatternAs(UIA_ValuePatternId).ok()? };
        unsafe { pat.CurrentValue().ok().map(|b| b.to_string()) }
    }

    fn children_of(uia: &IUIAutomation, el: &IUIAutomationElement) -> Vec<IUIAutomationElement> {
        let Ok(cond) = (unsafe { uia.CreateTrueCondition() }) else {
            return Vec::new();
        };
        let Ok(arr) = (unsafe { el.FindAll(TreeScope_Children, &cond) }) else {
            return Vec::new();
        };
        let len = unsafe { arr.Length().unwrap_or(0) };
        let mut out = Vec::with_capacity(len.max(0) as usize);
        for i in 0..len {
            if let Ok(item) = unsafe { arr.GetElement(i) } {
                out.push(item);
            }
        }
        out
    }

    fn is_list_control(ct: i32) -> bool {
        ct == UIA_ListControlTypeId.0
            || ct == UIA_TreeControlTypeId.0
            || ct == UIA_DataGridControlTypeId.0
    }

    struct PaneContainer {
        element: IUIAutomationElement,
        frame: Rect,
        row_count: usize,
    }

    fn collect_list_containers(
        uia: &IUIAutomation,
        root: &IUIAutomationElement,
        depth: usize,
        max_depth: usize,
        out: &mut Vec<PaneContainer>,
    ) {
        if depth > max_depth {
            return;
        }
        let ct = control_type_of(root);
        if is_list_control(ct) {
            if let Some(frame) = rect_of(root) {
                if frame.width >= 140.0 && frame.height >= 160.0 {
                    let rows = children_of(uia, root);
                    out.push(PaneContainer {
                        element: root.clone(),
                        frame,
                        row_count: rows.len(),
                    });
                    return;
                }
            }
        }
        for child in children_of(uia, root) {
            collect_list_containers(uia, &child, depth + 1, max_depth, out);
        }
    }

    fn find_chat_list_container(
        uia: &IUIAutomation,
        root: &IUIAutomationElement,
        win_frame: Rect,
    ) -> Option<PaneContainer> {
        let mut lists = Vec::new();
        collect_list_containers(uia, root, 0, 10, &mut lists);
        let left_boundary = win_frame.min_x() + win_frame.width * 0.45;
        let mut left: Vec<PaneContainer> = lists
            .into_iter()
            .filter(|c| c.frame.min_x() < left_boundary && c.frame.width <= win_frame.width * 0.48)
            .collect();
        left.sort_by(|a, b| {
            b.frame
                .height
                .partial_cmp(&a.frame.height)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| b.row_count.cmp(&a.row_count))
        });
        left.into_iter().next()
    }

    fn find_message_list_container(
        uia: &IUIAutomation,
        root: &IUIAutomationElement,
        win_frame: Rect,
        chat_list: Option<&PaneContainer>,
    ) -> Option<PaneContainer> {
        let mut lists = Vec::new();
        collect_list_containers(uia, root, 0, 10, &mut lists);
        let min_right_x = chat_list
            .map(|c| c.frame.max_x())
            .unwrap_or(win_frame.min_x() + win_frame.width * 0.25)
            - 15.0;
        let mut right: Vec<PaneContainer> = lists
            .into_iter()
            .filter(|c| c.frame.min_x() >= min_right_x && c.frame.width >= 240.0)
            .collect();
        right.sort_by(|a, b| {
            b.frame
                .area()
                .partial_cmp(&a.frame.area())
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        right.into_iter().next()
    }

    struct TextNode {
        text: String,
        control_type: i32,
        frame: Rect,
    }

    fn collect_text_nodes(
        uia: &IUIAutomation,
        root: &IUIAutomationElement,
        depth: usize,
        max_depth: usize,
        out: &mut Vec<TextNode>,
    ) {
        if depth > max_depth {
            return;
        }
        let ct = control_type_of(root);
        let frame = rect_of(root).unwrap_or(Rect::NULL);
        if ct == UIA_TextControlTypeId.0
            || ct == UIA_EditControlTypeId.0
            || ct == UIA_DocumentControlTypeId.0
        {
            let val = value_of(root).unwrap_or_default();
            let val_t = val.trim();
            let name = name_of(root);
            let name_t = name.trim();
            let text = if !val_t.is_empty() {
                val_t.to_string()
            } else {
                name_t.to_string()
            };
            if !text.is_empty() {
                out.push(TextNode {
                    text,
                    control_type: ct,
                    frame,
                });
            }
        } else if ct == UIA_ButtonControlTypeId.0 || ct == UIA_ImageControlTypeId.0 {
            let name = name_of(root);
            let text = name.trim();
            if !text.is_empty() && text.chars().count() <= 40 {
                out.push(TextNode {
                    text: text.to_string(),
                    control_type: ct,
                    frame,
                });
            }
        }
        for child in children_of(uia, root) {
            collect_text_nodes(uia, &child, depth + 1, max_depth, out);
        }
    }

    fn parse_unread_badge(s: &str) -> Option<i64> {
        let t = s.trim();
        if let Ok(n) = t.parse::<i64>() {
            if n > 0 && n <= 9999 {
                return Some(n);
            }
        }
        if let Some(prefix) = t.strip_suffix('+') {
            if let Ok(n) = prefix.parse::<i64>() {
                if n > 0 {
                    return Some(n);
                }
            }
        }
        if let Some(idx) = t.find("条未读") {
            let digits: String = t[..idx]
                .chars()
                .rev()
                .take_while(|c| c.is_ascii_digit() || c.is_whitespace())
                .filter(|c| c.is_ascii_digit())
                .collect::<String>()
                .chars()
                .rev()
                .collect();
            if let Ok(n) = digits.parse::<i64>() {
                if n > 0 {
                    return Some(n);
                }
            }
        }
        None
    }

    fn find_active_chat_header(
        uia: &IUIAutomation,
        root: &IUIAutomationElement,
        win_frame: Rect,
        chat_list: Option<&PaneContainer>,
    ) -> String {
        let min_x = chat_list
            .map(|c| c.frame.max_x())
            .unwrap_or(win_frame.min_x() + win_frame.width * 0.25)
            - 10.0;
        let max_y = win_frame.min_y() + 88.0;
        let mut texts: Vec<TextNode> = Vec::new();

        fn walk(
            uia: &IUIAutomation,
            el: &IUIAutomationElement,
            depth: usize,
            min_x: f64,
            win_top: f64,
            max_y: f64,
            out: &mut Vec<TextNode>,
        ) {
            if depth > 7 {
                return;
            }
            let ct = control_type_of(el);
            if is_list_control(ct) {
                return;
            }
            if ct == UIA_TextControlTypeId.0 || ct == UIA_EditControlTypeId.0 {
                if let Some(f) = rect_of(el) {
                    if f.min_x() >= min_x
                        && f.min_y() >= win_top
                        && f.max_y() <= max_y
                        && f.width >= 16.0
                    {
                        let name = name_of(el);
                        let t = name.trim();
                        if !t.is_empty() && !is_time_like_text(t) {
                            out.push(TextNode {
                                text: t.to_string(),
                                control_type: ct,
                                frame: f,
                            });
                        }
                    }
                }
            }
            for child in children_of(uia, el) {
                walk(uia, &child, depth + 1, min_x, win_top, max_y, out);
            }
        }

        walk(uia, root, 0, min_x, win_frame.min_y(), max_y, &mut texts);
        texts.sort_by(|a, b| {
            if (a.frame.min_y() - b.frame.min_y()).abs() > 8.0 {
                a.frame
                    .min_y()
                    .partial_cmp(&b.frame.min_y())
                    .unwrap_or(std::cmp::Ordering::Equal)
            } else {
                a.frame
                    .min_x()
                    .partial_cmp(&b.frame.min_x())
                    .unwrap_or(std::cmp::Ordering::Equal)
            }
        });
        texts.into_iter().next().map(|n| n.text).unwrap_or_default()
    }

    fn find_composer(
        uia: &IUIAutomation,
        root: &IUIAutomationElement,
        win_frame: Rect,
        chat_list: Option<&PaneContainer>,
        for_write: bool,
    ) -> Option<IUIAutomationElement> {
        let min_x = chat_list
            .map(|c| c.frame.max_x())
            .unwrap_or(win_frame.min_x() + win_frame.width * 0.25)
            - 20.0;
        let min_y = win_frame.min_y() + win_frame.height * 0.48;
        let mut found: Vec<IUIAutomationElement> = Vec::new();

        fn walk(
            uia: &IUIAutomation,
            el: &IUIAutomationElement,
            depth: usize,
            min_x: f64,
            min_y: f64,
            for_write: bool,
            out: &mut Vec<IUIAutomationElement>,
        ) {
            if depth > 12 {
                return;
            }
            let ct = control_type_of(el);
            if is_list_control(ct) {
                return;
            }
            if ct == UIA_EditControlTypeId.0 || ct == UIA_DocumentControlTypeId.0 {
                if let Some(f) = rect_of(el) {
                    if f.width >= 180.0
                        && f.height >= 24.0
                        && f.min_x() >= min_x
                        && f.min_y() >= min_y
                    {
                        if let Ok(pat) = unsafe {
                            el.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                        } {
                            let ro = unsafe {
                                pat.CurrentIsReadOnly()
                                    .map(|b| b.as_bool())
                                    .unwrap_or(true)
                            };
                            let readable = unsafe { pat.CurrentValue().is_ok() };
                            let enabled = is_enabled_of(el);
                            if readable_composer(
                                enabled,
                                true,
                                !ro,
                                readable,
                                !for_write,
                            ) && (!for_write || !ro)
                            {
                                out.push(el.clone());
                            }
                        }
                    }
                }
            }
            for child in children_of(uia, el) {
                walk(uia, &child, depth + 1, min_x, min_y, for_write, out);
            }
        }

        walk(uia, root, 0, min_x, min_y, for_write, &mut found);
        if found.len() == 1 {
            found.into_iter().next()
        } else {
            None
        }
    }

    fn find_send_button(
        uia: &IUIAutomation,
        root: &IUIAutomationElement,
        win_frame: Rect,
        composer_frame: Rect,
    ) -> Option<IUIAutomationElement> {
        let mut found: Vec<IUIAutomationElement> = Vec::new();

        fn walk(
            uia: &IUIAutomation,
            el: &IUIAutomationElement,
            depth: usize,
            win_frame: Rect,
            bounds: Rect,
            out: &mut Vec<IUIAutomationElement>,
        ) {
            if depth > 12 {
                return;
            }
            let ct = control_type_of(el);
            if is_list_control(ct) {
                return;
            }
            if ct == UIA_ButtonControlTypeId.0 {
                if let Some(f) = rect_of(el) {
                    if f.min_y() >= bounds.min_y() - 20.0
                        && f.min_x() >= bounds.min_x()
                        && win_frame.intersects(f)
                    {
                        let label = name_of(el);
                        let trimmed = label.trim();
                        let label_ok = trimmed == "发送"
                            || trimmed.eq_ignore_ascii_case("send")
                            || trimmed.starts_with("发送(");
                        if label_ok
                            && unsafe {
                                el.GetCurrentPatternAs::<IUIAutomationInvokePattern>(
                                    UIA_InvokePatternId,
                                )
                            }
                            .is_ok()
                        {
                            out.push(el.clone());
                        }
                    }
                }
            }
            for child in children_of(uia, el) {
                walk(uia, &child, depth + 1, win_frame, bounds, out);
            }
        }

        walk(uia, root, 0, win_frame, composer_frame, &mut found);
        if found.len() == 1 {
            found.into_iter().next()
        } else {
            None
        }
    }

    struct ChatRowInfo {
        element: IUIAutomationElement,
        name: String,
        subtitle: String,
        preview: String,
        time_text: String,
        unread_count: i64,
        has_unread_dot: bool,
        selected: bool,
    }

    fn parse_chat_rows(
        uia: &IUIAutomation,
        chat_list: &PaneContainer,
        win_frame: Rect,
        limit: usize,
    ) -> Vec<ChatRowInfo> {
        let clip = chat_list.frame.intersection(win_frame);
        if clip.is_null_or_empty() {
            return Vec::new();
        }
        let mut out = Vec::new();
        for row in children_of(uia, &chat_list.element) {
            if out.len() >= limit {
                break;
            }
            let Some(row_frame) = rect_of(&row) else {
                continue;
            };
            if !sidebar_row_visible(row_frame, clip) {
                continue;
            }
            let selected = unsafe {
                row.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                    UIA_SelectionItemPatternId,
                )
                .ok()
                .and_then(|p| p.CurrentIsSelected().ok())
                .map(|b| b.as_bool())
                .unwrap_or(false)
            };

            let mut nodes = Vec::new();
            collect_text_nodes(uia, &row, 0, 8, &mut nodes);
            nodes.sort_by(|a, b| {
                if (a.frame.min_y() - b.frame.min_y()).abs() > 8.0 {
                    a.frame
                        .min_y()
                        .partial_cmp(&b.frame.min_y())
                        .unwrap_or(std::cmp::Ordering::Equal)
                } else {
                    a.frame
                        .min_x()
                        .partial_cmp(&b.frame.min_x())
                        .unwrap_or(std::cmp::Ordering::Equal)
                }
            });

            let mut unread_count = 0i64;
            for n in &nodes {
                if let Some(badge) = parse_unread_badge(&n.text) {
                    if n.frame.width < 46.0 {
                        unread_count = unread_count.max(badge);
                    }
                }
            }

            let mut name = String::new();
            let mut subtitle = String::new();
            let mut preview = String::new();
            let mut time_text = String::new();
            let mut name_y: Option<f64> = None;

            for n in nodes.iter().filter(|n| {
                n.control_type == UIA_TextControlTypeId.0
                    || n.control_type == UIA_EditControlTypeId.0
                    || n.control_type == UIA_DocumentControlTypeId.0
            }) {
                if let Some(badge) = parse_unread_badge(&n.text) {
                    if n.frame.width < 46.0 {
                        unread_count = unread_count.max(badge);
                        continue;
                    }
                }
                if is_time_like_text(&n.text)
                    && n.frame.max_x() > row_frame.min_x() + row_frame.width * 0.55
                {
                    if time_text.is_empty() {
                        time_text = n.text.clone();
                    }
                    continue;
                }
                if name.is_empty() {
                    name = n.text.clone();
                    name_y = Some(n.frame.min_y());
                } else if let Some(ny) = name_y {
                    if (n.frame.min_y() - ny).abs() <= 8.0
                        && subtitle.is_empty()
                        && n.text.chars().count() <= 24
                    {
                        subtitle = n.text.clone();
                    } else if preview.is_empty() {
                        preview = n.text.clone();
                    }
                }
            }

            if name.is_empty() {
                let row_name = name_of(&row);
                let trimmed = row_name.trim();
                if !trimmed.is_empty() {
                    let parts: Vec<&str> = trimmed.split(',').map(str::trim).collect();
                    name = parts[0].to_string();
                    if parts.len() > 1 {
                        preview = parts[1..].join(" ");
                    }
                    if unread_count == 0 {
                        if let Some(b) = parse_unread_badge(trimmed) {
                            unread_count = b;
                        }
                    }
                }
            }

            if !name.is_empty() {
                let has_unread_dot = children_of(uia, &row).iter().any(|child| {
                    control_type_of(child) == UIA_ButtonControlTypeId.0
                        && rect_of(child)
                            .map(|b| {
                                is_unread_dot(
                                    b.min_x() - row_frame.min_x(),
                                    b.width,
                                    b.height,
                                    &name_of(child),
                                )
                            })
                            .unwrap_or(false)
                });
                out.push(ChatRowInfo {
                    element: row,
                    name,
                    subtitle,
                    preview,
                    time_text,
                    unread_count,
                    has_unread_dot,
                    selected,
                });
            }
        }
        out
    }

    fn normalize_inline_attachments(raw: &str) -> (String, bool) {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return (String::new(), false);
        }
        let stripped = trimmed.replace('\u{FFFC}', "");
        if stripped.trim().is_empty() {
            return ("[图片]".to_string(), true);
        }
        (trimmed.replace('\u{FFFC}', "[表情/图片]"), false)
    }

    fn infer_media_type(text: &str, only_attachment: bool) -> &'static str {
        if only_attachment {
            return "image";
        }
        let t = text.trim();
        if matches!(
            t,
            "[图片]" | "[表情]" | "[表情/图片]" | "[Image]" | "[Sticker]"
        ) {
            return "image";
        }
        if matches!(t, "[语音]" | "[Voice]") {
            return "voice";
        }
        if matches!(t, "[文件]" | "[视频]" | "[File]" | "[Video]") {
            return "file";
        }
        if t.starts_with("[链接]") || t.starts_with("[卡片]") || t.starts_with("[小程序]") {
            return "card";
        }
        "text"
    }

    fn parse_messages(
        uia: &IUIAutomation,
        message_list: &PaneContainer,
        win_frame: Rect,
        chat_name: &str,
        limit: usize,
        allow_partial: bool,
    ) -> Option<(Vec<ParsedMessage>, bool)> {
        let clip = message_list.frame.intersection(win_frame);
        if clip.is_null_or_empty() {
            return None;
        }
        let all_rows = children_of(uia, &message_list.element);
        let last_all = all_rows.last()?;
        let last_all_frame = rect_of(last_all)?;
        if !clip.intersects(last_all_frame) || last_all_frame.max_y() > clip.max_y() + 2.0 {
            return None;
        }

        let visible: Vec<&IUIAutomationElement> = all_rows
            .iter()
            .filter(|r| rect_of(r).map(|f| clip.intersects(f)).unwrap_or(false))
            .collect();
        let start = visible.len().saturating_sub(limit + 10);
        let mut tail = MessageTail::new();

        for row in &visible[start..] {
            let mut nodes = Vec::new();
            collect_text_nodes(uia, row, 0, 9, &mut nodes);
            let mut parts: Vec<TextNode> = nodes
                .into_iter()
                .filter(|n| {
                    n.control_type == UIA_TextControlTypeId.0
                        || n.control_type == UIA_EditControlTypeId.0
                        || n.control_type == UIA_DocumentControlTypeId.0
                })
                .collect();
            parts.sort_by(|a, b| {
                a.frame
                    .min_y()
                    .partial_cmp(&b.frame.min_y())
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then_with(|| {
                        a.frame
                            .min_x()
                            .partial_cmp(&b.frame.min_x())
                            .unwrap_or(std::cmp::Ordering::Equal)
                    })
            });

            let clock_only = parts.len() == 1
                && parts[0].control_type == UIA_TextControlTypeId.0
                && classify_bubble(parts[0].frame, clip, &parts[0].text) == "divider";

            if parts.is_empty() || clock_only {
                let kids = children_of(uia, row);
                let images: Vec<&IUIAutomationElement> = kids
                    .iter()
                    .filter(|c| control_type_of(c) == UIA_ImageControlTypeId.0)
                    .collect();
                if !images.is_empty() {
                    if !standalone_image_allowed(
                        allow_partial,
                        images.len(),
                        kids.len(),
                        parts.len(),
                    ) {
                        return None;
                    }
                    let img_rect = rect_of(images[0])?;
                    let row_rect = rect_of(row)?;
                    let side = image_bubble_side(img_rect, row_rect, clip)?;
                    if let Some(label) = parts.first() {
                        if !inline_time_label(
                            label.frame,
                            clip,
                            &label.text,
                            label.control_type == UIA_TextControlTypeId.0,
                            img_rect.min_y(),
                        ) {
                            return None;
                        }
                        tail.time = label.text.clone();
                    }
                    tail.rows.push(ParsedMessage {
                        direction: side.to_string(),
                        sender: if side == "inbound" {
                            chat_name.to_string()
                        } else {
                            "Me".to_string()
                        },
                        text: "[图片]".to_string(),
                        msg_type: "image".to_string(),
                        time_text: tail.time.clone(),
                    });
                    continue;
                }
            }

            if parts.len() > 1
                && inline_time_label(
                    parts[0].frame,
                    clip,
                    &parts[0].text,
                    parts[0].control_type == UIA_TextControlTypeId.0,
                    parts[1].frame.min_y(),
                )
            {
                tail.time = parts[0].text.clone();
                parts.remove(0);
            }

            let primary_idx = parts
                .iter()
                .enumerate()
                .max_by(|(_, a), (_, b)| {
                    a.frame
                        .area()
                        .partial_cmp(&b.frame.area())
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
                .map(|(i, _)| i);

            let Some(pidx) = primary_idx else {
                let row_name = name_of(row);
                let desc = row_name.trim();
                if is_time_like_text(desc) {
                    tail.time = desc.to_string();
                    continue;
                }
                if !desc.is_empty() || !tail.cut_before_unreadable(allow_partial) {
                    return None;
                }
                continue;
            };

            let primary_frame = parts[pidx].frame;
            let primary_text = parts[pidx].text.clone();
            let direction = classify_bubble(primary_frame, clip, &primary_text);
            if parts.len() == 1 && direction == "divider" {
                tail.time = primary_text;
                continue;
            }
            if direction != "inbound" && direction != "outbound" {
                return None;
            }

            let mut sender = if direction == "outbound" {
                "Me".to_string()
            } else {
                chat_name.to_string()
            };
            let mut body: Vec<String> = Vec::new();
            for part in &parts {
                if part.frame.is_null_or_empty() {
                    return None;
                }
                if direction == "inbound"
                    && parts.len() > 1
                    && body.is_empty()
                    && part.frame.height <= 22.0
                    && part.frame.min_y() < primary_frame.min_y() - 6.0
                {
                    sender = part.text.clone();
                    continue;
                }
                if classify_bubble(part.frame, clip, &part.text) != direction {
                    return None;
                }
                body.push(part.text.clone());
            }
            let (norm_text, only_att) = normalize_inline_attachments(&body.join("\n"));
            if norm_text.is_empty() {
                return None;
            }
            tail.rows.push(ParsedMessage {
                direction: direction.to_string(),
                sender,
                msg_type: infer_media_type(&norm_text, only_att).to_string(),
                text: norm_text,
                time_text: tail.time.clone(),
            });
        }

        tail.window(limit)
    }

    struct LiveControls<'a> {
        uia: &'a IUIAutomation,
        win: WeComWindowCandidate,
        root: IUIAutomationElement,
        list: PaneContainer,
        context: String,
        limit: usize,
        deadline_ms: Option<f64>,
        archive: bool,
        allow_partial: bool,
        home: String,
        started_tick: u32,
        field_for_action: Option<IUIAutomationElement>,
        button_for_action: Option<IUIAutomationElement>,
        expected_draft: Option<String>,
    }

    impl<'a> LiveControls<'a> {
        fn now_ms() -> f64 {
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs_f64() * 1000.0)
                .unwrap_or(0.0)
        }

        fn valid_window(&self) -> bool {
            let writing = self.deadline_ms.is_some();
            let discovery = discover_wxwork();
            // A second instance may appear after the first check, even hidden in the tray.
            if writing && discovery.all_pids.len() != 1 {
                return false;
            }
            let Some(live) = unique_main_wxwork_window(&discovery.visible_windows, writing) else {
                return false;
            };
            live.pid == self.win.pid
                && live.hwnd == self.win.hwnd
                && !live.minimized
                && live.frame == self.win.frame
                && compute_context_id(&live).as_deref() == Some(self.context.as_str())
                && check_uipi_accessible(live.pid)
        }

        fn rows(&self) -> Vec<ChatRowInfo> {
            parse_chat_rows(self.uia, &self.list, self.win.frame, 200)
        }
    }

    impl<'a> AxControls for LiveControls<'a> {
        fn pause(&mut self) {
            std::thread::sleep(Duration::from_millis(75));
        }

        fn may_act(&mut self) -> bool {
            if let Some(deadline) = self.deadline_ms {
                if capture_only_enabled(&self.home)
                    || !parent_connected()
                    || Self::now_ms() + 100.0 >= deadline
                {
                    return false;
                }
            }
            if !self.valid_window() {
                return false;
            }
            let is_fg = unsafe { GetForegroundWindow() == self.win.hwnd };
            let margin_ms = if is_fg { 1500 } else { 0 };
            user_idle_and_unlocked(self.started_tick, margin_ms)
        }

        fn selected(&mut self) -> Option<AxTarget> {
            if !self.valid_window() {
                return None;
            }
            let all = self.rows();
            let selected: Vec<&ChatRowInfo> = all.iter().filter(|r| r.selected).collect();
            if selected.len() != 1 {
                return None;
            }
            let item = selected[0];
            let dup_count = all
                .iter()
                .filter(|r| r.name.to_lowercase() == item.name.to_lowercase())
                .count();
            if dup_count != 1 {
                return None;
            }
            let header =
                find_active_chat_header(self.uia, &self.root, self.win.frame, Some(&self.list));
            if !header_matches_target(&header, &item.name) {
                return None;
            }
            Some(AxTarget {
                context: self.context.clone(),
                name: item.name.clone(),
                subtitle: item.subtitle.clone(),
            })
        }

        fn composer(&mut self) -> Option<String> {
            let field = self.field_for_action.clone().or_else(|| {
                find_composer(
                    self.uia,
                    &self.root,
                    self.win.frame,
                    Some(&self.list),
                    self.deadline_ms.is_some(),
                )
            })?;
            value_of(&field)
        }

        fn has_button(&mut self) -> bool {
            let field = find_composer(self.uia, &self.root, self.win.frame, Some(&self.list), true);
            let button = field
                .as_ref()
                .and_then(rect_of)
                .and_then(|f| find_send_button(self.uia, &self.root, self.win.frame, f));
            self.field_for_action = field;
            self.button_for_action = button;
            self.button_for_action.is_some()
        }

        fn select(&mut self, target: &AxTarget) -> bool {
            if target.context != self.context {
                return false;
            }
            let all = self.rows();
            let matches: Vec<&ChatRowInfo> = all
                .iter()
                .filter(|r| r.name.to_lowercase() == target.name.to_lowercase())
                .collect();
            if matches.len() != 1 {
                return false;
            }
            let row = matches[0];
            if row.name != target.name
                || row.subtitle != target.subtitle
                || row.selected
                || (self.archive && !archive_may_select(row.unread_count, row.has_unread_dot))
                || self.composer().as_deref() != Some("")
                || !self.may_act()
            {
                return false;
            }
            if let Ok(sel) = unsafe {
                row.element
                    .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                        UIA_SelectionItemPatternId,
                    )
            } {
                return self.may_act() && unsafe { sel.Select() }.is_ok();
            }
            if let Ok(inv) = unsafe {
                row.element
                    .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
            } {
                return self.may_act() && unsafe { inv.Invoke() }.is_ok();
            }
            false
        }

        fn sample(&mut self, target: &AxTarget) -> Option<AxObservation> {
            let header =
                find_active_chat_header(self.uia, &self.root, self.win.frame, Some(&self.list));
            if !header_matches_target(&header, &target.name) {
                return None;
            }
            let msg_pane =
                find_message_list_container(self.uia, &self.root, self.win.frame, Some(&self.list))?;
            let (rows, partial) = parse_messages(
                self.uia,
                &msg_pane,
                self.win.frame,
                &target.name,
                self.limit,
                self.allow_partial,
            )?;
            let header_after =
                find_active_chat_header(self.uia, &self.root, self.win.frame, Some(&self.list));
            if header_after != header {
                return None;
            }
            Some(AxObservation {
                target: target.clone(),
                header,
                at_bottom: true,
                messages: rows,
                partial,
            })
        }

        fn write(&mut self, text: &str) -> bool {
            let Some(field) = self.field_for_action.clone() else {
                return false;
            };
            if value_of(&field).as_deref() != Some("") || !self.may_act() {
                return false;
            }
            let Ok(pat) = (unsafe {
                field.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
            }) else {
                return false;
            };
            self.expected_draft = Some(text.to_string());
            let bstr = BSTR::from(text);
            unsafe { pat.SetValue(&bstr) }.is_ok()
        }

        fn press(&mut self) -> bool {
            let Some(btn) = self.button_for_action.clone() else {
                return false;
            };
            let Some(expected) = self.expected_draft.clone() else {
                return false;
            };
            if self.composer().as_deref() != Some(expected.as_str())
                || is_enabled_of(&btn) != Some(true)
                || !self.may_act()
            {
                return false;
            }
            let Ok(inv) = (unsafe {
                btn.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
            }) else {
                return false;
            };
            unsafe { inv.Invoke() }.is_ok()
        }
    }

    fn flag_value<'a>(args: &'a [String], name: &str) -> Option<&'a str> {
        args.iter()
            .position(|a| a == name)
            .and_then(|i| args.get(i + 1))
            .map(String::as_str)
    }

    fn has_flag(args: &[String], name: &str) -> bool {
        args.iter().any(|a| a == name)
    }

    fn fail(code: &str, msg: &str, not_attempted: bool) -> (Value, i32) {
        let mut obj = json!({
            "ok": false,
            "error_code": code,
            "error_message": msg,
        });
        if not_attempted {
            obj["delivery_state"] = json!("not_attempted");
        }
        (obj, 1)
    }

    #[derive(Deserialize)]
    struct SendPayload {
        text: String,
    }

    fn read_send_text_from_stdin() -> Option<String> {
        let stdin = io::stdin();
        let mut limited = stdin.lock().take(65_536);
        let mut line = String::new();
        let n = limited.read_line(&mut line).ok()?;
        if n == 0 || line.len() >= 65_536 {
            return None;
        }
        let parsed: SendPayload =
            serde_json::from_str(line.trim_end_matches(&['\r', '\n'][..])).ok()?;
        Some(parsed.text)
    }

    pub fn run_command(cmd: &str, args: &[String], home: &str) -> (Value, i32) {
        let writing = cmd == "send-verified";
        let discovery = discover_wxwork();
        let candidates = discovery.visible_windows;
        let unique_pids = discovery.all_pids;

        if writing && (capture_only_enabled(home) || unique_pids.len() != 1) {
            return fail("AX_READ_ONLY", "当前只允许读取。", true);
        }

        let _com = match ComGuard::init() {
            Ok(g) => g,
            Err(code) => return fail(code, "无法初始化 Windows COM/UIA 环境。", writing),
        };
        let uia: IUIAutomation = match unsafe {
            CoCreateInstance(
                &CUIAutomation,
                Option::<&windows::core::IUnknown>::None,
                CLSCTX_INPROC_SERVER,
            )
        } {
                Ok(u) => u,
                Err(_) => return fail("UIA_UNAVAILABLE", "无法创建 Windows UI Automation 实例。", writing),
            };

        let accessible = unique_pids
            .iter()
            .all(|&pid| check_uipi_accessible(pid));

        if cmd == "status" && (!status_reads_window(args) || !accessible) {
            let running = !unique_pids.is_empty();
            let summary = if !running {
                "企业微信未运行"
            } else if accessible {
                "企业微信运行中 · UIA权限已就绪"
            } else {
                "企业微信运行中 · UIPI 权限级别不匹配（请以与企微相同权限级别启动）"
            };
            return (
                json!({
                    "ok": true,
                    "running": running,
                    "ax_trusted": accessible,
                    "status_summary": summary,
                }),
                0,
            );
        }

        let chosen = unique_main_wxwork_window(&candidates, writing);
        if !candidates.is_empty() && chosen.is_none() {
            let mut obj = json!({
                "ok": false,
                "error_code": "AX_CONTEXT_AMBIGUOUS",
                "error_message": "无法核实唯一的企微主窗口。",
                "running": true,
                "ax_trusted": accessible,
            });
            if writing {
                obj["delivery_state"] = json!("not_attempted");
            }
            return (obj, 1);
        }

        if cmd == "status" {
            let Some(win) = chosen else {
                return (
                    json!({
                        "ok": true,
                        "running": false,
                        "ax_trusted": true,
                        "status_summary": "企业微信未运行",
                    }),
                    0,
                );
            };
            let is_active = unsafe { GetForegroundWindow() == win.hwnd };
            let root = unsafe { uia.ElementFromHandle(win.hwnd).ok() };
            let mut payload = json!({
                "ok": true,
                "running": true,
                "pid": win.pid,
                "is_active": is_active,
                "is_hidden": win.minimized,
                "app_name": "企业微信",
                "ax_trusted": accessible,
                "window_found": true,
                "window_minimized": win.minimized,
                "window_frame": [
                    win.frame.min_x() as i64,
                    win.frame.min_y() as i64,
                    win.frame.width as i64,
                    win.frame.height as i64
                ],
            });
            if let Some(root_el) = root {
                let chat_list = find_chat_list_container(&uia, &root_el, win.frame);
                let msg_list =
                    find_message_list_container(&uia, &root_el, win.frame, chat_list.as_ref());
                let composer =
                    find_composer(&uia, &root_el, win.frame, chat_list.as_ref(), false);
                let active_chat =
                    find_active_chat_header(&uia, &root_el, win.frame, chat_list.as_ref());
                let rows = chat_list
                    .as_ref()
                    .map(|c| parse_chat_rows(&uia, c, win.frame, 60))
                    .unwrap_or_default();
                let total_unread: i64 = rows.iter().map(|r| r.unread_count).sum();
                payload["chat_list_found"] = json!(chat_list.is_some());
                payload["chat_rows_loaded"] = json!(rows.len());
                payload["message_list_found"] = json!(msg_list.is_some());
                payload["composer_found"] = json!(composer.is_some());
                payload["active_chat"] = json!(active_chat);
                payload["unread_total"] = json!(total_unread);
                payload["status_summary"] = json!(format!(
                    "Windows 企业微信运行中 (PID {}) · UIA已就绪 · 已识别会话 {} 个",
                    win.pid,
                    rows.len()
                ));
            }
            return (payload, 0);
        }

        let Some(win) = chosen else {
            return fail("WECOM_NOT_RUNNING", "企业微信未运行，请先打开企业微信桌面端", writing);
        };
        if !accessible {
            return (
                json!({
                    "ok": false,
                    "error_code": "AX_NOT_TRUSTED",
                    "error_message": "UIPI 权限不足，无法访问已提权的企业微信窗口。",
                    "running": true,
                    "pid": win.pid,
                    "ax_trusted": false,
                    "delivery_state": "not_attempted",
                }),
                1,
            );
        }
        let Ok(root_el) = (unsafe { uia.ElementFromHandle(win.hwnd) }) else {
            return fail("WINDOW_NOT_FOUND", "无法获取企业微信 UIA 窗口根元素。", writing);
        };

        match cmd {
            "chats" => {
                let Some(context) = compute_context_id(&win) else {
                    return fail("AX_CONTEXT_CHANGED", "企微窗口未就绪。", false);
                };
                let limit = flag_value(args, "--limit")
                    .and_then(|v| v.parse::<usize>().ok())
                    .unwrap_or(40)
                    .clamp(1, 200);
                let Some(chat_list) = find_chat_list_container(&uia, &root_el, win.frame) else {
                    return fail("CHAT_LIST_NOT_FOUND", "未定位到企业微信左侧会话列表。", false);
                };
                let rows = parse_chat_rows(&uia, &chat_list, win.frame, limit);
                let items: Vec<Value> = rows
                    .iter()
                    .map(|r| {
                        json!({
                            "name": r.name,
                            "subtitle": r.subtitle,
                            "preview": r.preview,
                            "time_text": r.time_text,
                            "unread_count": r.unread_count,
                            "has_unread_dot": r.has_unread_dot,
                            "selected": r.selected,
                        })
                    })
                    .collect();
                let active_chat =
                    find_active_chat_header(&uia, &root_el, win.frame, Some(&chat_list));
                (
                    json!({
                        "ok": true,
                        "context_id": context,
                        "active_chat": active_chat,
                        "count": items.len(),
                        "chats": items,
                    }),
                    0,
                )
            }
            "read-verified" | "send-verified" => {
                let sending = cmd == "send-verified";
                let deadline = flag_value(args, "--deadline-ms").and_then(|v| v.parse::<f64>().ok());
                let Some(target_name) = args.get(1) else {
                    return fail("AX_CONTEXT_CHANGED", "企微上下文不可核对。", true);
                };
                let Some(context) = compute_context_id(&win) else {
                    return fail("AX_CONTEXT_CHANGED", "企微上下文不可核对。", true);
                };
                if flag_value(args, "--context-id") != Some(context.as_str()) {
                    return fail("AX_CONTEXT_CHANGED", "企微上下文不可核对。", true);
                }
                let Some(subtitle) = flag_value(args, "--subtitle") else {
                    return fail("AX_CONTEXT_CHANGED", "企微上下文不可核对。", true);
                };
                let Some(chat_list) = find_chat_list_container(&uia, &root_el, win.frame) else {
                    return fail("AX_CONTEXT_CHANGED", "企微上下文不可核对。", true);
                };
                let target = AxTarget {
                    context: context.clone(),
                    name: target_name.clone(),
                    subtitle: subtitle.to_string(),
                };
                let archive = !sending && has_flag(args, "--archive");
                let max_lim = if archive { 200 } else { 20 };
                let limit = flag_value(args, "--limit")
                    .and_then(|v| v.parse::<usize>().ok())
                    .unwrap_or(20)
                    .clamp(1, max_lim);
                let mut controls = LiveControls {
                    uia: &uia,
                    win,
                    root: root_el,
                    list: chat_list,
                    context: context.clone(),
                    limit,
                    deadline_ms: if sending { deadline } else { None },
                    archive,
                    allow_partial: !sending && capture_only_enabled(home),
                    home: home.to_string(),
                    started_tick: current_tick_ms(),
                    field_for_action: None,
                    button_for_action: None,
                    expected_draft: None,
                };

                if sending {
                    let Some(until) = deadline else {
                        return fail("AX_GUARD_REQUIRED", "发送凭据缺失。", true);
                    };
                    if !until.is_finite() {
                        return fail("AX_GUARD_REQUIRED", "发送凭据缺失。", true);
                    }
                    let Some(expected) = flag_value(args, "--expected-tail") else {
                        return fail("AX_GUARD_REQUIRED", "发送凭据缺失。", true);
                    };
                    let Some(text) = read_send_text_from_stdin() else {
                        return fail("AX_GUARD_REQUIRED", "发送凭据缺失。", true);
                    };
                    let res = guarded_send(
                        &mut controls,
                        &target,
                        expected,
                        &text,
                        has_flag(args, "--dry-run"),
                    );
                    if res.state == "local_visible" {
                        let sent_id = format!(
                            "uia_local_{}",
                            local_digest(&[vec![
                                context,
                                expected.to_string(),
                                LiveControls::now_ms().to_string(),
                            ]])
                        );
                        return (
                            json!({
                                "ok": true,
                                "delivery_state": res.state,
                                "external_sent_id": sent_id,
                            }),
                            0,
                        );
                    }
                    return (
                        json!({
                            "ok": false,
                            "delivery_state": res.state,
                            "error_code": res.code,
                        }),
                        0,
                    );
                }

                let Some(read) = guarded_read(
                    &mut controls,
                    &target,
                    has_flag(args, "--current-only"),
                    has_flag(args, "--restore"),
                ) else {
                    return fail(
                        "AX_OBSERVATION_INCOMPLETE",
                        "用户正在操作或缺少连续的会话证据。",
                        false,
                    );
                };
                let token = read.tail_token();
                let msgs: Vec<Value> = read
                    .messages
                    .iter()
                    .map(|m| {
                        json!({
                            "direction": m.direction,
                            "sender": m.sender,
                            "text": m.text,
                            "msg_type": m.msg_type,
                            "time_text": m.time_text,
                        })
                    })
                    .collect();
                (
                    json!({
                        "ok": true,
                        "verified": true,
                        "at_bottom": read.at_bottom,
                        "context_id": context,
                        "chat_name": target.name,
                        "subtitle": target.subtitle,
                        "active_header": read.header,
                        "messages": msgs,
                        "count": msgs.len(),
                        "tail_token": token,
                        "partial_window": read.partial,
                    }),
                    0,
                )
            }
            _ => fail(
                "AX_GUARD_REQUIRED",
                "请使用与当前版本匹配的企微桥。旧版读写指令已停用。",
                false,
            ),
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::*;

    pub fn run_command(_cmd: &str, _args: &[String], _home: &str) -> (Value, i32) {
        (
            json!({
                "ok": false,
                "error_code": "AX_UNSUPPORTED_PLATFORM",
                "error_message": "wecom-uia is only supported on Windows.",
                "delivery_state": "not_attempted",
            }),
            1,
        )
    }
}

pub use imp::run_command;
