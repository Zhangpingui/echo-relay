use serde_json::{json, Value};

#[cfg(windows)]
mod imp {
    use super::*;
    #[cfg(test)]
    mod window_smoke;
    use crate::safety::{
        archive_may_select, classify_bubble, guarded_read, guarded_send, header_matches_target,
        image_bubble_side, inline_time_label, is_main_wecom_title, is_time_like_text,
        is_unread_dot, local_digest, readable_composer, readable_wecom_index, sidebar_row_visible,
        sidebar_badge, sidebar_fallback, unread_count_label, SidebarBadge, SidebarRole,
        standalone_image_allowed, status_reads_window, unique_main_window_index, AxControls,
        is_minimized_watch, minimized_watch_snapshot, sidebar_index, watch_anchor_state, watch_off_bottom,
        watch_header_frame, AxObservation, AxTarget, MessageTail, ParsedMessage, Rect,
        inline_attachment_marker, recent_window_requested, ObservationScope, SidebarEvidence,
        valid_send_arguments, verified_option_index, BottomIssue, BottomProof, PassiveReadRequest,
        AxSendResult, WatchComposer, WatchRow,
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
        IUIAutomationTextPattern, TextPatternRangeEndpoint_End, TextPatternRangeEndpoint_Start,
        UIA_TextPatternId, UIA_ValuePatternId,
        IUIAutomationGridPattern, IUIAutomationScrollPattern, UIA_GridPatternId, UIA_ScrollPatternId,
        UIA_IsGridPatternAvailablePropertyId, UIA_IsScrollPatternAvailablePropertyId,
        UIA_PositionInSetPropertyId, UIA_SizeOfSetPropertyId, UIA_PROPERTY_ID,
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
        allow_missing_minimized_frame: bool,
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
        if chosen.frame.is_null_or_empty() && !(allow_missing_minimized_frame && chosen.minimized) {
            return None;
        }
        Some((*chosen).clone())
    }

    fn compute_context_id(win: &WeComWindowCandidate) -> Option<String> {
        if win.minimized {
            return None;
        }
        probe_context_id(win)
    }

    fn probe_context_id(win: &WeComWindowCandidate) -> Option<String> {
        if !is_main_wecom_title(&win.title) {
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

    fn watch_window_unchanged(win: &WeComWindowCandidate, epoch: &str) -> bool {
        window_unchanged(win, epoch, false)
    }

    fn bound_window(win: &WeComWindowCandidate, epoch: &str, writing: bool) -> Option<WeComWindowCandidate> {
        let live = discover_wxwork();
        if writing && live.all_pids.len() != 1 {
            return None;
        }
        let current = unique_main_wxwork_window(&live.visible_windows, writing, true)?;
        (current.hwnd == win.hwnd
            && current.pid == win.pid
            && probe_context_id(&current).as_deref() == Some(epoch)
            && live.all_pids.iter().all(|&pid| check_uipi_accessible(pid)))
            .then_some(current)
    }

    fn window_unchanged(win: &WeComWindowCandidate, epoch: &str, writing: bool) -> bool {
        let Some(current) = bound_window(win, epoch, writing) else {
            return false;
        };
        current.minimized == win.minimized
            && (current.frame == win.frame
                || (win.minimized && current.frame.is_null_or_empty() && win.frame.is_null_or_empty()))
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

    // A failed item lookup may hide a duplicate name or a message between
    // two visible bubbles. Strict observations require the entire sequence.
    fn checked_children(
        uia: &IUIAutomation,
        el: &IUIAutomationElement,
    ) -> Option<Vec<IUIAutomationElement>> {
        let condition = unsafe { uia.CreateTrueCondition() }.ok()?;
        let children = unsafe { el.FindAll(TreeScope_Children, &condition) }.ok()?;
        let len = unsafe { children.Length() }.ok()?;
        (0..len).map(|i| unsafe { children.GetElement(i) }.ok()).collect()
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

    fn row_selection_state(row: &IUIAutomationElement) -> Option<bool> {
        unsafe {
            row.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId)
                .ok()
                .and_then(|p| p.CurrentIsSelected().ok())
                .map(|b| b.as_bool())
        }
    }

    fn row_selected(row: &IUIAutomationElement) -> bool {
        row_selection_state(row).unwrap_or(false)
    }

    // Sample only roles and positions, never labels or values, while
    // distinguishing an icon rail from two-line conversation rows.
    fn sidebar_evidence(
        uia: &IUIAutomation,
        list: &PaneContainer,
        clip: Rect,
        right_pane: bool,
    ) -> SidebarEvidence {
        fn labels(
            uia: &IUIAutomation,
            node: &IUIAutomationElement,
            depth: usize,
            row: Rect,
            positions: &mut Vec<f64>,
        ) {
            if depth > 5 {
                return;
            }
            let ct = control_type_of(node);
            if ct == UIA_TextControlTypeId.0 || ct == UIA_EditControlTypeId.0
                || ct == UIA_DocumentControlTypeId.0
            {
                if let Some(rect) = rect_of(node).filter(|r| row.intersects(*r)) {
                    positions.push(rect.min_y());
                }
                return;
            }
            for child in children_of(uia, node) {
                labels(uia, &child, depth + 1, row, positions);
            }
        }
        let rows = children_of(uia, &list.element);
        let mut evidence = SidebarEvidence {
            text_rows: 0,
            layered_rows: 0,
            selected_rows: rows.iter().filter(|r| row_selected(r)).count(),
            right_pane,
        };
        for (row, frame) in rows.iter()
            .filter_map(|r| rect_of(r).map(|frame| (r, frame)))
            .filter(|(_, frame)| sidebar_row_visible(*frame, clip))
            .take(8)
        {
            let mut positions = Vec::new();
            labels(uia, row, 0, frame, &mut positions);
            if !positions.is_empty() {
                evidence.text_rows += 1;
                let first = positions.iter().copied().fold(f64::INFINITY, f64::min);
                let last = positions.iter().copied().fold(f64::NEG_INFINITY, f64::max);
                if last - first > 8.0 {
                    evidence.layered_rows += 1;
                }
            }
        }
        evidence
    }

    fn find_chat_list_container(
        uia: &IUIAutomation,
        root: &IUIAutomationElement,
        win_frame: Rect,
    ) -> Option<PaneContainer> {
        let mut lists = Vec::new();
        collect_list_containers(uia, root, 0, 10, &mut lists);
        let left_boundary = win_frame.min_x() + win_frame.width * 0.45;
        let mut left = Vec::new();
        let mut evidence = Vec::new();
        for (index, pane) in lists.iter().enumerate() {
            let clip = pane.frame.intersection(win_frame);
            if clip.is_null_or_empty() || clip.min_x() >= left_boundary
                || clip.width > win_frame.width * 0.48
            {
                continue;
            }
            let right = lists.iter().any(|p| {
                p.frame.min_x() >= clip.max_x() - 15.0 && p.frame.width >= 240.0
                    && p.frame.intersects(win_frame) && p.frame.max_y() > clip.min_y()
                    && p.frame.min_y() < clip.max_y()
            });
            left.push(index);
            evidence.push(sidebar_evidence(uia, pane, clip, right));
        }
        let index = left[sidebar_index(&evidence)?];
        Some(lists.swap_remove(index))
    }

    fn find_message_list_container(
        uia: &IUIAutomation,
        root: &IUIAutomationElement,
        win_frame: Rect,
        chat_list: Option<&PaneContainer>,
    ) -> Option<PaneContainer> {
        message_pane(uia, root, win_frame, chat_list, false)
    }

    fn message_pane(
        uia: &IUIAutomation,
        root: &IUIAutomationElement,
        win_frame: Rect,
        chat_list: Option<&PaneContainer>,
        require_unique: bool,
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
        if require_unique && right.len() != 1 {
            return None;
        }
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
        strict: bool,
    ) -> Option<()> {
        if depth > max_depth {
            return (!strict).then_some(());
        }
        let ct = control_type_of(root);
        if strict && ct == 0 {
            return None;
        }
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
            if strict && text.is_empty() {
                return None;
            }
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
            // Retain empty buttons as well: unread dots can be inside groups.
            // Message parsing separately excludes button and image labels.
            if (ct == UIA_ButtonControlTypeId.0 || !text.is_empty()) && text.chars().count() <= 40 {
                out.push(TextNode {
                    text: text.to_string(),
                    control_type: ct,
                    frame,
                });
            }
        }
        let children = if strict { checked_children(uia, root)? } else { children_of(uia, root) };
        for child in children {
            collect_text_nodes(uia, &child, depth + 1, max_depth, out, strict)?;
        }
        Some(())
    }

    fn parse_unread_badge(node: &TextNode, row: Rect) -> SidebarBadge {
        let role = if node.control_type == UIA_ButtonControlTypeId.0 {
            SidebarRole::Button
        } else if node.control_type == UIA_ImageControlTypeId.0 {
            SidebarRole::Image
        } else {
            SidebarRole::Text
        };
        sidebar_badge(role, &node.text, node.frame, row)
    }

    fn find_active_chat_header(
        uia: &IUIAutomation,
        root: &IUIAutomationElement,
        win_frame: Rect,
        chat_list: Option<&PaneContainer>,
    ) -> String {
        read_chat_header(uia, root, win_frame, chat_list, false)
    }

    fn read_chat_header(
        uia: &IUIAutomation,
        root: &IUIAutomationElement,
        win_frame: Rect,
        chat_list: Option<&PaneContainer>,
        static_only: bool,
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
            static_only: bool,
            out: &mut Vec<TextNode>,
        ) {
            if depth > 7 {
                return;
            }
            let ct = control_type_of(el);
            if is_list_control(ct)
                || (static_only && (ct == UIA_EditControlTypeId.0 || ct == UIA_DocumentControlTypeId.0))
            {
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
                walk(uia, &child, depth + 1, min_x, win_top, max_y, static_only, out);
            }
        }

        walk(uia, root, 0, min_x, win_frame.min_y(), max_y, static_only, &mut texts);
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

    #[derive(Clone, Copy, PartialEq)]
    enum ComposerMode { Read, Write, Metadata }

    fn find_composer(
        uia: &IUIAutomation,
        root: &IUIAutomationElement,
        win_frame: Rect,
        chat_list: Option<&PaneContainer>,
        mode: ComposerMode,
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
            mode: ComposerMode,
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
                            let for_write = mode == ComposerMode::Write;
                            let readable = mode == ComposerMode::Metadata || unsafe { pat.CurrentValue().is_ok() };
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
                walk(uia, &child, depth + 1, min_x, min_y, mode, out);
            }
        }

        walk(uia, root, 0, min_x, min_y, mode, &mut found);
        if found.len() == 1 {
            found.into_iter().next()
        } else {
            None
        }
    }

    // Compare endpoints without reading or returning the user's draft.
    fn watch_composer(
        uia: &IUIAutomation,
        root: &IUIAutomationElement,
        frame: Rect,
        list: &PaneContainer,
    ) -> WatchComposer {
        let Some(field) = find_composer(uia, root, frame, Some(list), ComposerMode::Metadata) else {
            return WatchComposer::Missing;
        };
        let endpoints = unsafe {
            field.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId)
                .and_then(|pat| pat.DocumentRange())
                .and_then(|range| range.CompareEndpoints(
                    TextPatternRangeEndpoint_Start, &range, TextPatternRangeEndpoint_End,
                ))
        };
        match endpoints {
            Ok(0) => WatchComposer::Empty,
            Ok(n) if n < 0 => WatchComposer::Draft,
            _ => WatchComposer::Unknown,
        }
    }

    fn watch_chat_anchor(
        uia: &IUIAutomation,
        root: &IUIAutomationElement,
        frame: Rect,
        list: &PaneContainer,
        names: &[(&str, bool)],
        header: &str,
    ) -> &'static str {
        let messages = find_message_list_container(uia, root, frame, Some(list))
            .filter(|p| p.row_count > 0);
        let composer = watch_composer(uia, root, frame, list);
        watch_anchor_state(names, header, composer, messages.is_some(), || {
            let Some(pane) = messages else { return false };
            if rect_of(&pane.element) != Some(pane.frame) {
                return false;
            }
            // Watch never needs a complete-set proof. Only inspect the scroll
            // pattern and, if still needed, the last child's bounding box.
            let scroll = if pattern_available(&pane.element, UIA_IsScrollPatternAvailablePropertyId) == Some(true) {
                scroll_proof(&pane.element, pane.row_count)
            } else {
                Err(BottomIssue::PatternUnavailable)
            };
            watch_off_bottom(pane.frame.intersection(frame), scroll, || {
                let condition = unsafe { uia.CreateTrueCondition() }.ok()?;
                let rows = unsafe { pane.element.FindAll(TreeScope_Children, &condition) }.ok()?;
                let count = unsafe { rows.Length() }.ok()?;
                if count <= 0 || count as usize != pane.row_count {
                    return None;
                }
                let last = unsafe { rows.GetElement(count - 1) }.ok()?;
                rect_of(&last)
            })
        })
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
        archive_unread_uncertain: bool,
        selected: bool,
    }

    // Keep this separate from parse_chat_rows: no row name fallback, values,
    // combined accessibility labels or second-line previews are read here.
    fn watch_sidebar_rows(
        uia: &IUIAutomation,
        list: &PaneContainer,
        win_frame: Rect,
        limit: usize,
    ) -> Vec<WatchRow> {
        sidebar_metadata(uia, list, win_frame, limit, false).unwrap_or_default()
    }

    fn sidebar_metadata(
        uia: &IUIAutomation,
        list: &PaneContainer,
        win_frame: Rect,
        limit: usize,
        strict: bool,
    ) -> Option<Vec<WatchRow>> {
        #[derive(Default)]
        struct Header {
            labels: Vec<(Rect, String)>,
            unread: i64,
            dot: bool,
        }

        fn walk(
            uia: &IUIAutomation,
            node: &IUIAutomationElement,
            depth: usize,
            frame: Rect,
            header: &mut Header,
            strict: bool,
        ) -> Option<()> {
            if depth > 8 {
                return (!strict).then_some(());
            }
            let ct = control_type_of(node);
            if strict && ct == 0 {
                return None;
            }
            let is_text = ct == UIA_TextControlTypeId.0;
            if is_text || ct == UIA_ButtonControlTypeId.0 || ct == UIA_ImageControlTypeId.0 {
                let Some(b) = rect_of(node) else { return (!strict || !is_text).then_some(()) };
                if !watch_header_frame(b, frame) || (!is_text && b.width >= 46.0) {
                    return Some(());
                }
                let raw = name_of(node);
                if raw.contains(['\r', '\n']) || (is_text && raw.trim().is_empty()) {
                    return (!strict || !is_text).then_some(());
                }
                let text = raw.trim();
                if let Some(count) = unread_count_label(text).filter(|_| b.width < 46.0) {
                    header.unread = header.unread.max(count);
                } else if ct == UIA_ButtonControlTypeId.0
                    && is_unread_dot(b.min_x() - frame.min_x(), b.width, b.height, text)
                {
                    header.dot = true;
                } else if is_text && !text.is_empty() && !is_time_like_text(text) {
                    header.labels.push((b, text.to_string()));
                }
                return Some(());
            }
            let children = if strict { checked_children(uia, node)? } else { children_of(uia, node) };
            for child in children {
                walk(uia, &child, depth + 1, frame, header, strict)?;
            }
            Some(())
        }

        let clip = list.frame.intersection(win_frame);
        let mut out = Vec::new();
        let rows = if strict { checked_children(uia, &list.element)? } else { children_of(uia, &list.element) };
        if strict && rows.len() != list.row_count {
            return None;
        }
        for row in rows {
            if !strict && out.len() >= limit {
                break;
            }
            let Some(frame) = rect_of(&row) else {
                if strict { return None; }
                continue;
            };
            if !sidebar_row_visible(frame, clip) {
                continue;
            }
            if out.len() >= limit { return None; }
            let selected = if strict { row_selection_state(&row)? } else { row_selected(&row) };
            let children = if strict {
                checked_children(uia, &row)?
            } else {
                children_of(uia, &row)
            };
            let mut header = Header::default();
            for child in children {
                walk(uia, &child, 0, frame, &mut header, strict)?;
            }
            header.labels.sort_by(|a, b| a.0.min_x().total_cmp(&b.0.min_x()));
            let mut labels = header.labels.into_iter();
            let Some((rect, name)) = labels.next() else {
                if strict { return None; }
                continue;
            };
            let subtitle = labels
                .find(|(r, t)| (r.min_y() - rect.min_y()).abs() <= 8.0 && t.chars().count() <= 24)
                .map(|(_, t)| t)
                .unwrap_or_default();
            out.push(WatchRow {
                name,
                subtitle,
                selected,
                unread_count: header.unread,
                has_unread_dot: header.dot,
            });
        }
        Some(out)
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
            let selected = row_selected(&row);

            let mut nodes = Vec::new();
            let _ = collect_text_nodes(uia, &row, 0, 8, &mut nodes, false);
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
            let mut has_unread_dot = false;
            let mut archive_unread_uncertain = false;
            let mut name = String::new();
            let mut subtitle = String::new();
            let mut preview = String::new();
            let mut time_text = String::new();
            let mut name_y: Option<f64> = None;

            for n in &nodes {
                match parse_unread_badge(n, row_frame) {
                    SidebarBadge::Count(count) => {
                        unread_count = unread_count.max(count);
                        continue;
                    }
                    SidebarBadge::Dot => {
                        has_unread_dot = true;
                        continue;
                    }
                    SidebarBadge::Preview => {
                        if preview.is_empty() {
                            preview = n.text.clone();
                        }
                        continue;
                    }
                    SidebarBadge::Uncertain => {
                        archive_unread_uncertain = true;
                        continue;
                    }
                    SidebarBadge::Other => {}
                }
                if n.control_type != UIA_TextControlTypeId.0
                    && n.control_type != UIA_EditControlTypeId.0
                    && n.control_type != UIA_DocumentControlTypeId.0
                {
                    continue;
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
                if let Some((title, body)) = sidebar_fallback(&row_name, &preview) {
                    name = title.to_string();
                    if preview.is_empty() {
                        preview = body.to_string();
                    }
                    // A combined accessibility description can include the
                    // preview itself. It cannot establish a badge count.
                    archive_unread_uncertain |= unread_count_label(&row_name).is_some();
                }
            }

            if !name.is_empty() {
                out.push(ChatRowInfo {
                    element: row,
                    name,
                    subtitle,
                    preview,
                    time_text,
                    unread_count,
                    has_unread_dot,
                    archive_unread_uncertain,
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

    // Ignore provider defaults. A failed COM call, a missing property and a
    // genuine "unsupported" boolean must not be used interchangeably.
    fn pattern_available(element: &IUIAutomationElement, id: UIA_PROPERTY_ID) -> Option<bool> {
        let value = unsafe { element.GetCurrentPropertyValueEx(id, true) }.ok()?;
        let raw = unsafe { value.as_raw().Anonymous.Anonymous };
        if raw.vt != windows::core::imp::VT_BOOL {
            return None;
        }
        match unsafe { raw.Anonymous.boolVal } {
            -1 => Some(true),
            0 => Some(false),
            _ => None,
        }
    }

    fn set_property(element: &IUIAutomationElement, id: UIA_PROPERTY_ID) -> Option<i32> {
        let value = unsafe { element.GetCurrentPropertyValueEx(id, true) }.ok()?;
        let raw = unsafe { value.as_raw().Anonymous.Anonymous };
        (raw.vt == windows::core::imp::VT_I4).then(|| unsafe { raw.Anonymous.lVal })
    }

    fn scroll_proof(pane: &IUIAutomationElement, rows: usize) -> Result<BottomProof, BottomIssue> {
        use BottomIssue::{InvalidScroll, PatternUnavailable};
        let scroll: IUIAutomationScrollPattern = unsafe { pane.GetCurrentPatternAs(UIA_ScrollPatternId) }
            .map_err(|_| PatternUnavailable)?;
        let vertical = unsafe { scroll.CurrentVerticallyScrollable() }.map_err(|_| InvalidScroll)?;
        let position = unsafe { scroll.CurrentVerticalScrollPercent() }.map_err(|_| InvalidScroll)?;
        let view = unsafe { scroll.CurrentVerticalViewSize() }.map_err(|_| InvalidScroll)?;
        BottomProof::scroll(rows, vertical.0, position, view)
    }

    fn bottom_proof(
        pane: &IUIAutomationElement, rows: &[IUIAutomationElement],
    ) -> Result<BottomProof, BottomIssue> {
        use BottomIssue::{CountUnverified, PatternUnavailable};
        // Only a definitive absence of ScrollPattern can take this path.
        // Do not fetch or realize an offscreen cell to discover its position.
        let set_proof = || {
            let grid_count = if pattern_available(pane, UIA_IsGridPatternAvailablePropertyId).ok_or(PatternUnavailable)? {
                let grid: IUIAutomationGridPattern = unsafe { pane.GetCurrentPatternAs(UIA_GridPatternId) }
                    .map_err(|_| CountUnverified)?;
                Some(unsafe { grid.CurrentRowCount() }.map_err(|_| CountUnverified)?)
            } else {
                None
            };
            let positions = rows.iter().map(|row| Some((
                set_property(row, UIA_PositionInSetPropertyId)?,
                set_property(row, UIA_SizeOfSetPropertyId)?,
            )));
            BottomProof::complete_set(rows.len(), grid_count, positions)
        };
        BottomProof::from_provider(
            pattern_available(pane, UIA_IsScrollPatternAvailablePropertyId),
            || scroll_proof(pane, rows.len()), set_proof,
        )
    }

    struct BottomSample {
        pane: IUIAutomationElement,
        frame: Rect,
        last: IUIAutomationElement,
        end: Rect,
        proof: BottomProof,
    }

    #[derive(Default)]
    struct BottomCheck {
        previous: Option<BottomSample>,
        issue: Option<BottomIssue>,
        passive: bool,
    }

    impl BottomCheck {
        fn inspect(
            &self, uia: &IUIAutomation, pane: &PaneContainer, window: Rect, stable: bool,
        ) -> Result<(BottomSample, Vec<IUIAutomationElement>), BottomIssue> {
            use BottomIssue::{BottomChanged, LastRowClipped, RowsUnavailable};
            let frame = rect_of(&pane.element).ok_or(RowsUnavailable)?;
            let rows = checked_children(uia, &pane.element).ok_or(RowsUnavailable)?;
            if frame != pane.frame || rows.len() != pane.row_count {
                return Err(BottomChanged);
            }
            let last = rows.last().ok_or(RowsUnavailable)?;
            let proof = bottom_proof(&pane.element, &rows)?;
            let end = rect_of(last).ok_or(LastRowClipped)?;
            if !frame.intersection(window).contains_rect(end) {
                return Err(LastRowClipped);
            }
            if let Some(prior) = &self.previous {
                let same_pane = unsafe { uia.CompareElements(&prior.pane, &pane.element) }
                    .is_ok_and(|b| b.as_bool());
                let same_end = prior.frame == frame && prior.end == end
                    && unsafe { uia.CompareElements(&prior.last, last) }.is_ok_and(|b| b.as_bool());
                prior.proof.recheck(proof, same_pane, same_end, stable || self.passive)?;
            } else if stable {
                return Err(BottomChanged);
            }
            let snapshot = BottomSample { pane: pane.element.clone(), frame, last: last.clone(), end, proof };
            Ok((snapshot, rows))
        }

        fn observe(
            &mut self, uia: &IUIAutomation, pane: &PaneContainer, window: Rect, stable: bool,
        ) -> Option<Vec<IUIAutomationElement>> {
            // A later repaint in the same command cannot erase a failed proof.
            if self.issue.is_some() {
                return None;
            }
            match self.inspect(uia, pane, window, stable) {
                Ok((sample, rows)) => {
                    self.previous = Some(sample);
                    Some(rows)
                }
                Err(reason) => {
                    self.issue = Some(reason);
                    None
                }
            }
        }

        fn confirm(
            &mut self, uia: &IUIAutomation, root: &IUIAutomationElement, frame: Rect, list: &PaneContainer,
        ) -> bool {
            let Some(pane) = message_pane(uia, root, frame, Some(list), true) else {
                self.issue.get_or_insert(BottomIssue::SourceChanged);
                return false;
            };
            self.observe(uia, &pane, frame, true).is_some()
        }

        fn failure(&self, mut result: (Value, i32)) -> (Value, i32) {
            if let Some(issue) = self.issue {
                issue.annotate(&mut result.0);
            }
            result
        }
    }

    // A lone clock may be wrapped by a row/cell. Any sibling (including an
    // unlabelled attachment) means the row cannot be treated as a divider.
    fn single_static_clock(uia: &IUIAutomation, row: &IUIAutomationElement) -> bool {
        let mut node = row.clone();
        for _ in 0..=9 {
            let Some(children) = checked_children(uia, &node) else { return false };
            let ct = control_type_of(&node);
            if ct == UIA_TextControlTypeId.0 {
                return children.is_empty();
            }
            if ct == 0 || ct == UIA_EditControlTypeId.0 || ct == UIA_DocumentControlTypeId.0
                || ct == UIA_ButtonControlTypeId.0 || ct == UIA_ImageControlTypeId.0
            {
                return false;
            }
            let [child] = children.as_slice() else { return false };
            node = child.clone();
        }
        false
    }

    fn parse_messages(
        uia: &IUIAutomation,
        message_list: &PaneContainer,
        win_frame: Rect,
        chat_name: &str,
        limit: usize,
        allow_partial: bool,
        recent_window: bool,
        bottom: &mut BottomCheck,
    ) -> Option<(Vec<ParsedMessage>, bool)> {
        let clip = message_list.frame.intersection(win_frame);
        let all_rows = bottom.observe(uia, message_list, win_frame, false)?;

        let visible: Vec<&IUIAutomationElement> = all_rows
            .iter()
            .filter(|r| rect_of(r).map(|f| clip.intersects(f)).unwrap_or(false))
            .collect();
        if visible.is_empty() || !all_rows[all_rows.len() - visible.len()..]
            .iter()
            .zip(visible.iter())
            .all(|(actual, seen)| std::ptr::eq(actual, *seen))
        {
            bottom.issue = Some(BottomIssue::RowsUnavailable);
            return None;
        }
        let start = visible.len().saturating_sub(limit + 10);
        let mut tail = MessageTail::new();

        let accept_row = |row: &IUIAutomationElement, tail: &mut MessageTail, rows_after: usize| -> Option<()> {
            let mut nodes = Vec::new();
            collect_text_nodes(uia, row, 0, 9, &mut nodes, recent_window)?;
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

            if recent_window {
                let frame = rect_of(row)?;
                if !clip.contains_rect(frame) || parts.iter().any(|p| !frame.contains_rect(p.frame)) {
                    return None;
                }
            }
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
                        inline_marker: None,
                    });
                    return Some(());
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
                    if recent_window && !checked_children(uia, row)?.is_empty() {
                        return None;
                    }
                    tail.time = desc.to_string();
                    return Some(());
                }
                if !desc.is_empty() || !tail.cut_before_unreadable(allow_partial, rows_after) {
                    return None;
                }
                return Some(());
            };

            let primary_frame = parts[pidx].frame;
            let primary_text = parts[pidx].text.clone();
            let inline_marker = inline_attachment_marker(
                &primary_text,
                recent_window && parts.len() == 1
                    && (parts[pidx].control_type == UIA_EditControlTypeId.0
                        || parts[pidx].control_type == UIA_DocumentControlTypeId.0),
            );
            let direction = classify_bubble(primary_frame, clip, &primary_text);
            if parts.len() == 1 && direction == "divider" {
                if recent_window && (!clock_only || !single_static_clock(uia, row)) {
                    return None;
                }
                tail.time = primary_text;
                return Some(());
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
                inline_marker,
            });
            Some(())
        };
        for (index, row) in visible[start..].iter().enumerate() {
            let rows_after = visible.len() - start - index - 1;
            if accept_row(row, &mut tail, rows_after).is_none()
                && !tail.cut_before_unreadable(recent_window, rows_after)
            {
                return None;
            }
        }

        tail.window(limit)
    }

    fn read_passive(
        uia: &IUIAutomation,
        win: &WeComWindowCandidate,
        root: &IUIAutomationElement,
        request: &PassiveReadRequest,
        bottom: &mut BottomCheck,
    ) -> Result<Value, &'static str> {
        request.check_window(win.minimized, probe_context_id(win).as_deref())?;
        // GetWindowRect may describe only a minimized icon. Require a real,
        // stable UIA viewport, never an inferred position or restored window.
        let frame = rect_of(root).ok_or("AX_PASSIVE_SIDEBAR_UNAVAILABLE")?;
        let unchanged = || {
            (unsafe { root.CurrentProcessId().ok() }) == Some(win.pid as i32)
                && (unsafe { root.CurrentNativeWindowHandle().ok() }) == Some(win.hwnd)
                && rect_of(root) == Some(frame)
                && watch_window_unchanged(win, &request.target.context)
        };
        let confirm_current = || {
            if !unchanged() {
                return Err("AX_CONTEXT_CHANGED");
            }
            let list = find_chat_list_container(uia, root, frame)
                .ok_or("AX_PASSIVE_SIDEBAR_UNAVAILABLE")?;
            let rows = sidebar_metadata(uia, &list, frame, 200, true)
                .filter(|rows| !rows.is_empty())
                .ok_or("AX_PASSIVE_SIDEBAR_UNAVAILABLE")?;
            let header = read_chat_header(uia, root, frame, Some(&list), true);
            if !request.matches(&rows, &header) {
                return Err("AX_PASSIVE_SELECTION_UNVERIFIED");
            }
            if !unchanged() {
                return Err("AX_CONTEXT_CHANGED");
            }
            Ok(list)
        };
        request.verify(|| {
            let list = confirm_current()?;
            let Some(pane) = message_pane(uia, root, frame, Some(&list), true) else {
                bottom.issue = Some(BottomIssue::RowsUnavailable);
                return Err("AX_PASSIVE_OBSERVATION_INCOMPLETE");
            };
            let (messages, partial) = parse_messages(
                uia, &pane, frame, &request.target.name, request.limit, false, true, bottom,
            ).ok_or("AX_PASSIVE_OBSERVATION_INCOMPLETE")?;
            let again = confirm_current()?;
            if list.frame != again.frame
                || !unsafe { uia.CompareElements(&list.element, &again.element) }
                    .is_ok_and(|same| same.as_bool())
            {
                return Err("AX_PASSIVE_UNSTABLE");
            }
            if !bottom.confirm(uia, root, frame, &again) {
                return Err("AX_PASSIVE_OBSERVATION_INCOMPLETE");
            }
            if !unchanged() {
                return Err("AX_CONTEXT_CHANGED");
            }
            Ok(AxObservation {
                target: request.target.clone(),
                header: request.target.name.clone(),
                at_bottom: true,
                messages,
                partial,
                scope: ObservationScope::Legacy,
            }.with_recent_window())
        }, || std::thread::sleep(Duration::from_millis(75)))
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
        recent_window: bool,
        bottom: BottomCheck,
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
            let Some(live) = unique_main_wxwork_window(&discovery.visible_windows, writing, false) else {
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
                    if self.deadline_ms.is_some() { ComposerMode::Write } else { ComposerMode::Read },
                )
            })?;
            value_of(&field)
        }

        fn has_button(&mut self) -> bool {
            let field = find_composer(self.uia, &self.root, self.win.frame, Some(&self.list), ComposerMode::Write);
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
                || (self.archive && !archive_may_select(
                    row.unread_count, row.has_unread_dot, row.archive_unread_uncertain,
                ))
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
                let changed = self.may_act() && unsafe { sel.Select() }.is_ok();
                if changed { self.bottom.previous = None; }
                return changed;
            }
            if let Ok(inv) = unsafe {
                row.element
                    .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
            } {
                let changed = self.may_act() && unsafe { inv.Invoke() }.is_ok();
                if changed { self.bottom.previous = None; }
                return changed;
            }
            false
        }

        fn sample(&mut self, target: &AxTarget) -> Option<AxObservation> {
            if self.bottom.issue.is_some() {
                return None;
            }
            let header =
                find_active_chat_header(self.uia, &self.root, self.win.frame, Some(&self.list));
            if !header_matches_target(&header, &target.name) {
                return None;
            }
            let Some(msg_pane) = message_pane(self.uia, &self.root, self.win.frame, Some(&self.list), true) else {
                self.bottom.issue = Some(BottomIssue::RowsUnavailable);
                return None;
            };
            let (rows, partial) = parse_messages(
                self.uia,
                &msg_pane,
                self.win.frame,
                &target.name,
                self.limit,
                self.allow_partial,
                self.recent_window,
                &mut self.bottom,
            )?;
            let header_after =
                find_active_chat_header(self.uia, &self.root, self.win.frame, Some(&self.list));
            if header_after != header || !self.bottom.confirm(self.uia, &self.root, self.win.frame, &self.list) {
                return None;
            }
            let view = AxObservation {
                target: target.clone(),
                header,
                at_bottom: true,
                messages: rows,
                partial,
                scope: ObservationScope::Legacy,
            };
            Some(if self.recent_window { view.with_recent_window() } else { view })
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
            if !self.bottom.confirm(self.uia, &self.root, self.win.frame, &self.list)
                || value_of(&field).as_deref() != Some("") || !self.may_act()
            {
                return false;
            }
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
            if !self.bottom.confirm(self.uia, &self.root, self.win.frame, &self.list)
                || self.composer().as_deref() != Some(expected.as_str())
                || is_enabled_of(&btn) != Some(true) || !self.may_act()
            {
                return false;
            }
            unsafe { inv.Invoke() }.is_ok()
        }
    }

    fn flag_value<'a>(args: &'a [String], name: &str) -> Option<&'a str> {
        verified_option_index(args, name)
            .and_then(|i| args.get(i + 1))
            .map(String::as_str)
    }

    fn has_flag(args: &[String], name: &str) -> bool {
        verified_option_index(args, name).is_some()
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
        if writing && !valid_send_arguments(args) {
            return fail("AX_GUARD_REQUIRED", "发送参数不匹配。", true);
        }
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

        let watch = cmd == "chats" && has_flag(args, "--watch");
        let chosen = unique_main_wxwork_window(&candidates, writing, watch || cmd == "read-passive" || writing);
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
                    find_composer(&uia, &root_el, win.frame, chat_list.as_ref(), ComposerMode::Read);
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
        // Never acquire a UIA control or resume the send, even if the window
        // restores while the minimized refusal is being checked.
        let refuse_minimized_send = |win: &WeComWindowCandidate| {
            let result = AxSendResult::minimized_refusal(
                args,
                probe_context_id(win).as_deref(),
                read_send_text_from_stdin,
                |epoch| window_unchanged(win, epoch, true) && !capture_only_enabled(home) && parent_connected(),
                LiveControls::now_ms,
            );
            (json!({"ok":false, "delivery_state":result.state, "error_code":result.code}), 0)
        };
        if writing && win.minimized {
            return refuse_minimized_send(&win);
        }
        // A minimize can also invalidate the root or sidebar between discovery
        // and lookup. Only those two failures precede all interactive operations.
        let minimized_after_lookup_failure = || {
            if !writing {
                return None;
            }
            let current = bound_window(&win, &probe_context_id(&win)?, true)?;
            current.minimized.then(|| refuse_minimized_send(&current))
        };
        let root = unsafe { uia.ElementFromHandle(win.hwnd) };
        if cmd == "read-passive" {
            let Some(request) = PassiveReadRequest::parse(args) else {
                return fail("AX_PASSIVE_INVALID_REQUEST", "被动读取参数无效。", false);
            };
            let Ok(el) = root else {
                return fail("AX_PASSIVE_SIDEBAR_UNAVAILABLE", "无法核实最小化窗口的会话列表。", false);
            };
            let mut bottom = BottomCheck { passive: true, ..BottomCheck::default() };
            return match read_passive(&uia, &win, &el, &request, &mut bottom) {
                Ok(snapshot) => (snapshot, 0),
                Err(code) => bottom.failure(fail(code, "无法核实最小化窗口中的当前会话。", false)),
            };
        }
        if is_minimized_watch(args, win.minimized) {
            let Some(probe) = probe_context_id(&win) else {
                return fail("AX_CONTEXT_CHANGED", "企微窗口未就绪。", false);
            };
            let limit = flag_value(args, "--limit")
                .and_then(|v| v.parse::<usize>().ok())
                .unwrap_or(40)
                .clamp(1, 200);
            let rows = root.ok().and_then(|el| {
                // GetWindowRect may only describe the icon. UIA sometimes
                // still exposes an intact, internally consistent sidebar.
                let frame = rect_of(&el).unwrap_or(win.frame);
                if frame.is_null_or_empty() {
                    return None;
                }
                let list = find_chat_list_container(&uia, &el, frame)?;
                Some(watch_sidebar_rows(&uia, &list, frame, limit))
            });
            if !watch_window_unchanged(&win, &probe) {
                return fail("AX_CONTEXT_CHANGED", "企微窗口状态已变化。", false);
            }
            return (minimized_watch_snapshot(&probe, rows), 0);
        }
        let Ok(root_el) = root else {
            return minimized_after_lookup_failure().unwrap_or_else(||
                fail("WINDOW_NOT_FOUND", "无法获取企业微信 UIA 窗口根元素。", writing));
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
                let mut payload = json!({
                    "ok": true,
                    "context_id": context,
                    "active_chat": active_chat,
                    "count": items.len(),
                    "chats": items,
                });
                if watch {
                    let names: Vec<_> = rows.iter().map(|r| (r.name.as_str(), r.selected)).collect();
                    payload["anchor_state"] = json!(watch_chat_anchor(
                        &uia, &root_el, win.frame, &chat_list, &names, &active_chat,
                    ));
                    if !watch_window_unchanged(&win, &context) {
                        return fail("AX_CONTEXT_CHANGED", "企微窗口状态已变化。", false);
                    }
                }
                (payload, 0)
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
                    return minimized_after_lookup_failure().unwrap_or_else(||
                        fail("AX_CONTEXT_CHANGED", "企微上下文不可核对。", true));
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
                    recent_window: recent_window_requested(args),
                    bottom: BottomCheck::default(),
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
                        has_flag(args, "--current-only"),
                    ).checking_deadline(until, LiveControls::now_ms());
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
                    return controls.bottom.failure((
                        json!({
                            "ok": false,
                            "delivery_state": res.state,
                            "error_code": res.code,
                        }),
                        0,
                    ));
                }

                let Some(read) = guarded_read(
                    &mut controls,
                    &target,
                    has_flag(args, "--current-only"),
                    has_flag(args, "--restore"),
                ) else {
                    return controls.bottom.failure(fail(
                        "AX_OBSERVATION_INCOMPLETE",
                        "用户正在操作或缺少连续的会话证据。",
                        false,
                    ));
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
                let mut response = json!({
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
                });
                if controls.recent_window {
                    response["recent_window"] = json!(read.scope == ObservationScope::Recent);
                    // Use exactly the comparison scope guarded_send accepts.
                    if read.scope == ObservationScope::Full {
                        if let Some(short) = read.pinned(ObservationScope::Recent) {
                            let proof = short.tail_token();
                            if !proof.is_empty() {
                                response["recent_tail_token"] = json!(proof);
                            }
                        }
                    }
                }
                (response, 0)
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
