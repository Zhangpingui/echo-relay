use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Rect {
    pub const NULL: Rect = Rect {
        x: f64::NAN,
        y: f64::NAN,
        width: 0.0,
        height: 0.0,
    };

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn new(x: f64, y: f64, width: f64, height: f64) -> Self {
        Self {
            x,
            y,
            width,
            height,
        }
    }

    pub fn from_ltrb(left: f64, top: f64, right: f64, bottom: f64) -> Self {
        Self {
            x: left,
            y: top,
            width: right - left,
            height: bottom - top,
        }
    }

    pub fn is_null_or_empty(self) -> bool {
        !self.x.is_finite()
            || !self.y.is_finite()
            || !self.width.is_finite()
            || !self.height.is_finite()
            || self.width <= 0.0
            || self.height <= 0.0
    }

    pub fn min_x(self) -> f64 {
        self.x
    }

    pub fn max_x(self) -> f64 {
        self.x + self.width
    }

    pub fn min_y(self) -> f64 {
        self.y
    }

    pub fn max_y(self) -> f64 {
        self.y + self.height
    }

    pub fn mid_x(self) -> f64 {
        self.x + self.width * 0.5
    }

    pub fn mid_y(self) -> f64 {
        self.y + self.height * 0.5
    }

    pub fn area(self) -> f64 {
        if self.is_null_or_empty() {
            0.0
        } else {
            self.width * self.height
        }
    }

    pub fn intersects(self, other: Rect) -> bool {
        if self.is_null_or_empty() || other.is_null_or_empty() {
            return false;
        }
        self.min_x() < other.max_x()
            && other.min_x() < self.max_x()
            && self.min_y() < other.max_y()
            && other.min_y() < self.max_y()
    }

    pub fn contains_point(self, px: f64, py: f64) -> bool {
        if self.is_null_or_empty() || !px.is_finite() || !py.is_finite() {
            return false;
        }
        px >= self.min_x() && px <= self.max_x() && py >= self.min_y() && py <= self.max_y()
    }

    pub fn contains_rect(self, inner: Rect) -> bool {
        if self.is_null_or_empty() || inner.is_null_or_empty() {
            return false;
        }
        inner.min_x() >= self.min_x()
            && inner.max_x() <= self.max_x()
            && inner.min_y() >= self.min_y()
            && inner.max_y() <= self.max_y()
    }

    pub fn intersection(self, other: Rect) -> Rect {
        if !self.intersects(other) {
            return Rect::NULL;
        }
        let left = self.min_x().max(other.min_x());
        let top = self.min_y().max(other.min_y());
        let right = self.max_x().min(other.max_x());
        let bottom = self.max_y().min(other.max_y());
        if right <= left || bottom <= top {
            Rect::NULL
        } else {
            Rect::from_ltrb(left, top, right, bottom)
        }
    }
}

/// A row clipped at the top/bottom can be missing its unread badge.
/// Use the actual scroll viewport, not the potentially much taller table.
pub fn sidebar_row_visible(frame: Rect, clip: Rect) -> bool {
    !clip.is_null_or_empty()
        && frame.width > 0.0
        && frame.height >= 48.0
        && frame.min_y() >= clip.min_y() - 1.0
        && frame.max_y() <= clip.max_y() + 1.0
        && clip.contains_point(frame.mid_x(), frame.mid_y())
}

/// The final materialized UIA child may be somewhere in the middle of a
/// virtualized list. Geometry and provider evidence are both required.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BottomIssue {
    PatternUnavailable,
    InvalidScroll,
    ScrolledUp,
    CountUnverified,
    RowsUnavailable,
    LastRowClipped,
    SourceChanged,
    BottomChanged,
}

impl BottomIssue {
    pub fn annotate(self, failure: &mut serde_json::Value) {
        let reason = match self {
            Self::PatternUnavailable => "uia_pattern_unavailable",
            Self::InvalidScroll => "uia_scroll_invalid",
            Self::ScrolledUp => "not_at_bottom",
            Self::CountUnverified => "uia_row_count_unverified",
            Self::RowsUnavailable => "table_rows_unavailable",
            Self::LastRowClipped => "last_row_clipped",
            Self::SourceChanged => "uia_bottom_source_changed",
            Self::BottomChanged => "uia_bottom_changed",
        };
        failure["observation_stage"] = "message_bottom".into();
        failure["observation_reason"] = reason.into();
        failure["bottom_verified"] = false.into();
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum BottomSource { Scroll, Unscrollable, GridAndSet, Set }

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BottomProof {
    source: BottomSource,
    rows: usize,
    view_size: f64,
}

impl BottomProof {
    pub fn from_provider(
        scroll_available: Option<bool>,
        scroll: impl FnOnce() -> Result<Self, BottomIssue>,
        complete_set: impl FnOnce() -> Result<Self, BottomIssue>,
    ) -> Result<Self, BottomIssue> {
        match scroll_available {
            Some(true) => scroll(),
            Some(false) => complete_set(),
            None => Err(BottomIssue::PatternUnavailable),
        }
    }

    pub fn scroll(rows: usize, vertical: i32, percent: f64, view_size: f64) -> Result<Self, BottomIssue> {
        if rows == 0 {
            return Err(BottomIssue::RowsUnavailable);
        }
        let source = match vertical {
            1 if view_size > 0.0 && view_size < 100.0 && (0.0..=100.0).contains(&percent) => {
                if percent != 100.0 {
                    return Err(BottomIssue::ScrolledUp);
                }
                BottomSource::Scroll
            }
            // UIA_ScrollPatternNoScroll is -1, not a position of zero.
            0 if percent == -1.0 && view_size == 100.0 => BottomSource::Unscrollable,
            _ => return Err(BottomIssue::InvalidScroll),
        };
        Ok(Self { source, rows, view_size })
    }

    pub fn complete_set(
        rows: usize, grid_count: Option<i32>, positions: impl IntoIterator<Item = Option<(i32, i32)>>,
    ) -> Result<Self, BottomIssue> {
        // GridPattern can omit unloaded hidden rows. Independently require
        // one-based positions and matching set sizes for the entire list.
        let count = i32::try_from(rows).map_err(|_| BottomIssue::CountUnverified)?;
        if count == 0 || grid_count.is_some_and(|n| n != count)
            || !positions.into_iter().eq((1..=count).map(|i| Some((i, count))))
        {
            return Err(BottomIssue::CountUnverified);
        }
        let source = if grid_count.is_some() { BottomSource::GridAndSet } else { BottomSource::Set };
        Ok(Self { source, rows, view_size: 100.0 })
    }

    pub fn recheck(
        self, next: Self, same_pane: bool, same_end: bool, require_unchanged: bool,
    ) -> Result<(), BottomIssue> {
        if !same_pane || self.source != next.source {
            return Err(BottomIssue::SourceChanged);
        }
        if require_unchanged && (!same_end || self != next) {
            return Err(BottomIssue::BottomChanged);
        }
        Ok(())
    }
}

pub fn status_reads_window(arguments: &[String]) -> bool {
    !arguments
        .iter()
        .any(|a| a == "--prompt" || a == "--permission-only")
}

pub fn is_minimized_watch(args: &[String], minimized: bool) -> bool {
    minimized && args.first().map(String::as_str) == Some("chats")
        && args.iter().any(|arg| arg == "--watch")
}

// Leave the contact name and option values opaque, even when they look
// exactly like a flag. Only option positions may choose a dispatch method.
fn verified_options(args: &[String]) -> Vec<usize> {
    let mut positions = Vec::new();
    let mut i = 2;
    while i < args.len() {
        positions.push(i);
        match args[i].as_str() {
            "--subtitle" | "--context-id" | "--deadline-ms" | "--expected-tail" | "--limit" => i += 2,
            _ => i += 1,
        }
    }
    positions
}

pub fn verified_option_index(args: &[String], name: &str) -> Option<usize> {
    if !matches!(args.first().map(String::as_str), Some("read-verified" | "send-verified")) {
        return args.iter().position(|a| a == name);
    }
    verified_options(args).into_iter().find(|&i| args[i] == name)
}

pub fn recent_window_requested(args: &[String]) -> bool {
    matches!(args.first().map(String::as_str), Some("read-verified" | "send-verified"))
        && verified_option_index(args, "--recent-window").is_some()
}

pub fn valid_send_arguments(args: &[String]) -> bool {
    if args.first().map(String::as_str) != Some("send-verified") || args.len() < 2 || args[1].is_empty() {
        return false;
    }
    let mut seen = std::collections::BTreeSet::new();
    for i in verified_options(args) {
        let name = args[i].as_str();
        if !seen.insert(name) {
            return false;
        }
        let value = args.get(i + 1);
        let valid = match name {
            "--current-only" | "--recent-window" | "--dry-run" => true,
            "--subtitle" => value.is_some(),
            "--context-id" | "--expected-tail" => value.is_some_and(|s| !s.is_empty() && !s.starts_with("--")),
            "--deadline-ms" => value.and_then(|v| v.parse::<f64>().ok()).is_some_and(f64::is_finite),
            "--limit" => value.and_then(|v| v.parse::<usize>().ok()).is_some_and(|n| (1..=20).contains(&n)),
            // No alternate dispatch on Windows, including --verified-return.
            _ => false,
        };
        if !valid {
            return false;
        }
    }
    ["--subtitle", "--context-id", "--expected-tail", "--deadline-ms"]
        .iter().all(|key| seen.contains(key))
}

#[derive(Clone, Copy)]
pub struct SidebarEvidence {
    pub text_rows: usize,
    pub layered_rows: usize,
    pub selected_rows: usize,
    pub right_pane: bool,
}

/// Ignore icon rails. A tied structural match is unsafe for both observation and actions.
pub fn sidebar_index(candidates: &[SidebarEvidence]) -> Option<usize> {
    let mut best = 0;
    let mut result = None;
    for (index, c) in candidates.iter().enumerate() {
        let rank = [c.layered_rows > 0, c.selected_rows == 1, c.right_pane]
            .into_iter()
            .filter(|signal| *signal)
            .count();
        if c.text_rows == 0 || rank < 2 || rank < best {
            continue;
        }
        result = (rank > best).then_some(index);
        best = rank;
    }
    result
}

/// Reject preview lines and full-row controls before requesting their labels.
pub fn watch_header_frame(frame: Rect, row: Rect) -> bool {
    row.contains_rect(frame) && frame.max_y() <= row.mid_y() + 1.0
}

#[derive(Serialize)]
pub struct WatchRow {
    pub name: String,
    pub subtitle: String,
    pub selected: bool,
    pub unread_count: i64,
    pub has_unread_dot: bool,
}

pub fn minimized_watch_snapshot(probe: &str, rows: Option<Vec<WatchRow>>) -> serde_json::Value {
    serde_json::json!({
        "ok": true,
        "window_minimized": true,
        "observe_only": true,
        "probe_context_id": probe,
        "chat_list_found": rows.is_some(),
        "chats": rows.unwrap_or_default(),
    })
}

#[derive(PartialEq)]
pub enum WatchComposer { Missing, Unknown, Draft, Empty }

/// Structural hints only. Never substitute these for guarded_read.
pub fn watch_anchor_state(
    rows: &[(&str, bool)],
    header: &str,
    composer: WatchComposer,
    has_messages: bool,
    off_bottom: impl FnOnce() -> bool,
) -> &'static str {
    let mut selected = rows.iter().filter(|row| row.1);
    let Some((name, _)) = selected.next() else { return "no_selection" };
    let key = name.to_lowercase();
    if selected.next().is_some() || rows.iter().filter(|row| row.0.to_lowercase() == key).count() != 1 {
        return "ambiguous";
    }
    if composer == WatchComposer::Missing {
        return "no_composer";
    }
    if !header_matches_target(header, name) {
        return "unverified";
    }
    if composer == WatchComposer::Draft {
        return "draft";
    }
    if !has_messages {
        return "no_messages";
    }
    if composer != WatchComposer::Empty {
        return "unverified";
    }
    if off_bottom() { "not_at_bottom" } else { "ready" }
}

/// Only a negative hint. Missing metadata still requires the usual guarded bottom proof.
pub fn watch_off_bottom(
    viewport: Rect,
    scroll: Result<BottomProof, BottomIssue>,
    last_row: impl FnOnce() -> Option<Rect>,
) -> bool {
    if viewport.is_null_or_empty() {
        return false;
    }
    if matches!(scroll, Err(BottomIssue::ScrolledUp)) {
        return true;
    }
    last_row().is_some_and(|r| {
        !r.is_null_or_empty()
            && r.min_x() < viewport.max_x()
            && r.max_x() > viewport.min_x()
            && r.max_y() > viewport.max_y()
    })
}

fn is_hh_mm(s: &str) -> bool {
    let bytes = s.as_bytes();
    let Some(colon) = bytes.iter().position(|&b| b == b':') else {
        return false;
    };
    let h = &s[..colon];
    let m = &s[colon + 1..];
    (h.len() == 1 || h.len() == 2)
        && m.len() == 2
        && h.bytes().all(|b| b.is_ascii_digit())
        && m.bytes().all(|b| b.is_ascii_digit())
}

fn split_optional_time(s: &str) -> (&str, bool) {
    if let Some(pos) = s.rfind(|c: char| c.is_whitespace()) {
        let head = s[..pos].trim_end();
        let tail = s[pos..].trim_start();
        if !head.is_empty() && is_hh_mm(tail) {
            return (head, true);
        }
    }
    (s, false)
}

fn is_ymd_or_md_date(s: &str) -> bool {
    let s = s.strip_suffix('日').unwrap_or(s);
    let parts: Vec<&str> = s.split(|c| c == '-' || c == '/' || c == '年' || c == '月').collect();
    match parts.as_slice() {
        [y, m, d] => {
            y.len() == 4
                && (m.len() == 1 || m.len() == 2)
                && (d.len() == 1 || d.len() == 2)
                && y.bytes().all(|b| b.is_ascii_digit())
                && m.bytes().all(|b| b.is_ascii_digit())
                && d.bytes().all(|b| b.is_ascii_digit())
                && s.chars().filter(|&c| c == '-' || c == '/' || c == '年' || c == '月').count() == 2
        }
        [m, d] => {
            (m.len() == 1 || m.len() == 2)
                && (d.len() == 1 || d.len() == 2)
                && m.bytes().all(|b| b.is_ascii_digit())
                && d.bytes().all(|b| b.is_ascii_digit())
                && s.chars().filter(|&c| c == '-' || c == '/' || c == '月').count() == 1
        }
        _ => false,
    }
}

pub fn is_time_like_text(s: &str) -> bool {
    let trimmed = s.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 24 {
        return false;
    }
    if is_hh_mm(trimmed) {
        return true;
    }
    let (prefix, _has_time) = split_optional_time(trimmed);
    const KEYWORDS: &[&str] = &[
        "昨天",
        "前天",
        "星期一",
        "星期二",
        "星期三",
        "星期四",
        "星期五",
        "星期六",
        "星期日",
        "星期天",
        "周一",
        "周二",
        "周三",
        "周四",
        "周五",
        "周六",
        "周日",
        "周天",
        "Yesterday",
        "Mon",
        "Tue",
        "Wed",
        "Thu",
        "Fri",
        "Sat",
        "Sun",
    ];
    if KEYWORDS.contains(&prefix) {
        return true;
    }
    is_ymd_or_md_date(prefix)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedMessage {
    pub direction: String,
    pub sender: String,
    pub text: String,
    pub msg_type: String,
    pub time_text: String,
    #[serde(skip)]
    pub inline_marker: Option<String>,
}

pub fn inline_attachment_marker(raw: &str, text_area: bool) -> Option<String> {
    let label = raw.trim();
    (text_area && matches!(label, "\u{fffc}" | "[图片]" | "[表情]" | "[表情/图片]" | "[Image]" | "[Sticker]"))
        .then(|| label.to_string())
}

/// Only a continuous, readable suffix can be compared to the next window.
/// An opaque row never becomes a guessed attachment, direction or timestamp.
#[derive(Clone, Debug, Default)]
pub struct MessageTail {
    pub rows: Vec<ParsedMessage>,
    pub time: String,
    partial: bool,
}

impl MessageTail {
    pub fn new() -> Self {
        Self::default()
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn is_partial(&self) -> bool {
        self.partial
    }

    pub fn cut_before_unreadable(&mut self, allowed: bool, rows_after: usize) -> bool {
        // Never bridge over an opaque row or keep its preceding timestamp.
        self.rows.clear();
        self.time.clear();
        self.partial = true;
        allowed && rows_after > 0
    }

    pub fn window(&self, limit: usize) -> Option<(Vec<ParsedMessage>, bool)> {
        if self.rows.is_empty() || limit == 0 {
            return None;
        }
        let start = self.rows.len().saturating_sub(limit);
        Some((self.rows[start..].to_vec(), self.partial))
    }
}

pub fn unread_count_label(s: &str) -> Option<i64> {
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

// A provider may expose a combined label when no separate name is available.
pub fn sidebar_fallback<'a>(label: &'a str, preview: &str) -> Option<(&'a str, &'a str)> {
    let (title, body) = label.split_once(',').unwrap_or((label, ""));
    let title = title.trim();
    if title.is_empty() || title == preview || title.chars().all(char::is_numeric)
        || unread_count_label(title).is_some() {
        return None;
    }
    Some((title, body.trim()))
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum SidebarRole { Text, Image, Button }

#[derive(Debug, PartialEq, Eq)]
pub enum SidebarBadge { Count(i64), Dot, Preview, Uncertain, Other }

// A narrow label such as "1" on the second line is still a message.
// Missing geometry is insufficient for intake or an archive switch.
pub fn sidebar_badge(role: SidebarRole, text: &str, frame: Rect, row: Rect) -> SidebarBadge {
    let inside = row.contains_rect(frame);
    if role == SidebarRole::Text && inside && frame.min_y() >= row.mid_y() - 1.0 {
        return SidebarBadge::Preview;
    }
    if let Some(count) = unread_count_label(text) {
        if frame.width < 46.0 {
            return if inside && (role != SidebarRole::Text || watch_header_frame(frame, row)) {
                SidebarBadge::Count(count)
            } else {
                SidebarBadge::Uncertain
            };
        }
    }
    if role == SidebarRole::Button && text.trim().is_empty() {
        let x = frame.min_x() - row.min_x();
        if !row.contains_rect(frame) {
            return SidebarBadge::Uncertain;
        }
        if is_unread_dot(x, frame.width, frame.height, text) {
            return SidebarBadge::Dot;
        }
        // Large unlabelled controls may be avatars. Keep the previous
        // archive restriction without inventing an incoming message.
        if x < 85.0 && frame.width >= 6.0 && frame.height >= 6.0 {
            return SidebarBadge::Uncertain;
        }
    }
    SidebarBadge::Other
}

/// A silent conversation may have a small, unlabelled badge instead of a number.
pub fn is_unread_dot(x_offset: f64, width: f64, height: f64, title: &str) -> bool {
    x_offset >= 0.0
        && x_offset < 85.0
        && (6.0..=24.0).contains(&width)
        && (6.0..=24.0).contains(&height)
        && title.trim().is_empty()
}

pub fn archive_may_select(unread: i64, has_dot: bool, uncertain: bool) -> bool {
    unread == 0 && !has_dot && !uncertain
}

pub fn is_main_wecom_title(title: &str) -> bool {
    let t = title.trim().to_lowercase();
    t == "企业微信" || t == "wecom" || t == "wework"
}

/// Some WeCom installs have an additional, windowless process. Only a
/// successful empty enumeration proves that the second process is inert.
pub fn readable_wecom_index(lists: &[Option<Vec<String>>], writing: bool) -> Option<usize> {
    if writing && lists.len() != 1 {
        return None;
    }
    let mut matched: Option<usize> = None;
    for (index, entry) in lists.iter().enumerate() {
        let titles = entry.as_ref()?;
        if titles.is_empty() {
            continue;
        }
        if matched.is_some() || unique_main_window_index(titles).is_none() {
            return None;
        }
        matched = Some(index);
    }
    matched
}

/// Multiple possible main windows are an ambiguous account context.
pub fn unique_main_window_index(titles: &[String]) -> Option<usize> {
    let mut matched: Option<usize> = None;
    for (i, title) in titles.iter().enumerate() {
        if is_main_wecom_title(title) {
            if matched.is_some() {
                return None;
            }
            matched = Some(i);
        }
    }
    matched
}

pub fn header_matches_target(header: &str, target_name: &str) -> bool {
    !target_name.is_empty() && header.trim() == target_name
}

/// Unsupported geometry is never evidence for a sender. In particular, "12:30"
/// can be a perfectly ordinary reply if it sits in a side-aligned bubble.
pub fn classify_bubble(frame: Rect, pane: Rect, text: &str) -> &'static str {
    if frame.width < 4.0
        || frame.height < 4.0
        || !pane.intersects(frame)
        || frame.min_x() < pane.min_x() - 1.0
        || frame.max_x() > pane.max_x() + 1.0
    {
        return "unknown";
    }
    let dx = frame.mid_x() - pane.mid_x();
    if dx.abs() <= 16.0 && is_time_like_text(text) {
        return "divider";
    }
    if dx < -24.0 {
        return "inbound";
    }
    if dx > 24.0 {
        return "outbound";
    }
    "unknown"
}

/// The top of the first row can be clipped. Never include an offscreen
/// clock as a sender or message just because the other half is visible.
pub fn inline_time_label(
    frame: Rect,
    pane: Rect,
    text: &str,
    is_static: bool,
    body_top: f64,
) -> bool {
    is_static
        && frame.width > 0.0
        && frame.height > 0.0
        && frame.height <= 32.0
        && (frame.mid_x() - pane.mid_x()).abs() <= 16.0
        && frame.max_y() <= body_top
        && is_time_like_text(text)
}

pub fn standalone_image_allowed(
    read_only: bool,
    images: usize,
    children: usize,
    labels: usize,
) -> bool {
    read_only && images == 1 && (labels == 0 || labels == 1) && children == labels + 1
}

/// Images and stickers are not distinguishable without their contents.
/// Reject tiny status icons, detached images and central UI decorations.
pub fn image_bubble_side(frame: Rect, row: Rect, pane: Rect) -> Option<&'static str> {
    if frame.width < 48.0
        || frame.height < 48.0
        || frame.width > pane.width * 0.70
        || !row.contains_rect(frame)
        || !pane.contains_point(frame.mid_x(), frame.mid_y())
        || frame.min_y() - row.min_y() > 52.0
        || row.max_y() - frame.max_y() > 40.0
    {
        return None;
    }
    let side = classify_bubble(frame, pane, "");
    if side == "inbound" && frame.min_x() - pane.min_x() <= 48.0 {
        return Some(side);
    }
    if side == "outbound" && pane.max_x() - frame.max_x() <= 48.0 {
        return Some(side);
    }
    None
}

pub fn readable_composer(
    enabled: Option<bool>,
    text_area: bool,
    writable: bool,
    readable: bool,
    for_read: bool,
) -> bool {
    if let Some(enabled) = enabled {
        return enabled;
    }
    for_read && text_area && writable && readable
}

pub fn local_digest(components: &[Vec<String>]) -> String {
    let Ok(bytes) = serde_json::to_vec(components) else {
        return String::new();
    };
    let digest = Sha256::digest(&bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AxTarget {
    pub context: String,
    pub name: String,
    pub subtitle: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ObservationScope {
    Legacy,
    Full,
    Recent,
}

/// Only the bridge can check an existing binding. The minimized-window
/// epoch identifies a process and a window and cannot establish a binding.
pub struct PassiveReadRequest {
    pub target: AxTarget,
    pub limit: usize,
}

impl PassiveReadRequest {
    pub fn parse(args: &[String]) -> Option<Self> {
        fn valid_label(s: &str) -> bool {
            s.chars().count() <= 512 && s == s.trim() && !s.starts_with("--")
                && !s.chars().any(char::is_control)
        }
        let [command, name, sub_flag, subtitle, epoch_flag, epoch, limit_flag, limit] = args else {
            return None;
        };
        if command != "read-passive" || name.is_empty() || !valid_label(name)
            || sub_flag != "--subtitle" || !valid_label(subtitle)
            || epoch_flag != "--probe-context" || epoch.len() != 64
            || !epoch.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            || limit_flag != "--limit"
        {
            return None;
        }
        let limit = limit.parse::<usize>().ok()?;
        (1..=20).contains(&limit).then(|| Self {
            target: AxTarget { context: epoch.clone(), name: name.clone(), subtitle: subtitle.clone() },
            limit,
        })
    }

    pub fn check_window(&self, minimized: bool, epoch: Option<&str>) -> Result<(), &'static str> {
        if !minimized {
            return Err("AX_PASSIVE_NOT_MINIMIZED");
        }
        if epoch != Some(self.target.context.as_str()) {
            return Err("AX_CONTEXT_CHANGED");
        }
        Ok(())
    }

    pub fn matches(&self, rows: &[WatchRow], header: &str) -> bool {
        let mut selected = rows.iter().filter(|row| row.selected);
        let Some(row) = selected.next() else { return false };
        let key = self.target.name.to_lowercase();
        selected.next().is_none() && row.name == self.target.name
            && row.subtitle == self.target.subtitle && header == self.target.name
            && rows.iter().filter(|r| r.name.to_lowercase() == key).count() == 1
    }

    /// The sampler has no access to an interactive driver or delivery state.
    pub fn verify(
        &self,
        mut sample: impl FnMut() -> Result<AxObservation, &'static str>,
        pause: impl FnOnce(),
    ) -> Result<serde_json::Value, &'static str> {
        let mut checked = || {
            let view = sample()?;
            if !view.valid(&self.target) || view.header != self.target.name || view.partial
                || view.messages.len() > self.limit || view.scope == ObservationScope::Legacy
                || (view.scope == ObservationScope::Recent
                    && (view.messages.len() != 3 || !view.strict_last_three()))
            {
                return Err("AX_PASSIVE_OBSERVATION_INCOMPLETE");
            }
            Ok(view)
        };
        let first = checked()?;
        pause();
        let second = checked()?;
        if first.scope != second.scope || first.messages != second.messages {
            return Err("AX_PASSIVE_UNSTABLE");
        }
        let messages: Vec<_> = second.messages.iter().map(|m| serde_json::json!({
            "direction": m.direction, "sender": m.sender, "text": m.text,
            "msg_type": m.msg_type, "time_text": m.time_text,
        })).collect();
        Ok(serde_json::json!({
            "ok": true, "observe_only": true, "window_minimized": true, "probe_context_id": self.target.context,
            "verified": true, "at_bottom": true, "chat_name": self.target.name, "active_header": second.header,
            "subtitle": self.target.subtitle, "messages": messages, "partial_window": false,
            "recent_window": second.scope == ObservationScope::Recent,
        }))
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AxObservation {
    pub target: AxTarget,
    pub header: String,
    pub at_bottom: bool,
    pub messages: Vec<ParsedMessage>,
    pub partial: bool,
    pub scope: ObservationScope,
}

impl AxObservation {
    fn strict_last_three(&self) -> bool {
        self.at_bottom && self.messages.len() >= 3
            && self.messages.iter().rev().take(3).enumerate().all(|(index, m)| {
                let marker = index == 2 && m.msg_type == "image" && m.inline_marker.is_some();
                matches!(m.direction.as_str(), "inbound" | "outbound") && (m.msg_type == "text" || marker)
                    && !m.sender.is_empty() && !m.text.trim().is_empty()
            })
    }

    /// Only the uninterrupted suffix after the last opaque row reaches here.
    pub fn with_recent_window(mut self) -> Self {
        self.scope = ObservationScope::Full;
        if self.partial && self.strict_last_three() {
            self.messages = self.messages.split_off(self.messages.len() - 3);
            self.scope = ObservationScope::Recent;
            self.partial = false;
        }
        self
    }

    /// A larger viewport after a repaint does not change the comparison width.
    pub(crate) fn pinned(&self, required: ObservationScope) -> Option<Self> {
        if self.partial {
            return None;
        }
        if self.scope == required {
            return Some(self.clone());
        }
        if self.scope != ObservationScope::Full || required != ObservationScope::Recent
            || !self.strict_last_three()
        {
            return None;
        }
        let mut view = self.clone();
        view.messages = view.messages.split_off(view.messages.len() - 3);
        view.scope = ObservationScope::Recent;
        Some(view)
    }

    fn matching(&self, expected: &str) -> Option<Self> {
        if expected.is_empty() {
            return None;
        }
        if self.tail_token() == expected {
            return Some(self.clone());
        }
        self.pinned(ObservationScope::Recent).filter(|view| view.tail_token() == expected)
    }

    pub fn keys(&self) -> Vec<Vec<String>> {
        self.messages
            .iter()
            .map(|m| {
                let mut key = vec![
                    m.direction.clone(),
                    m.sender.clone(),
                    m.msg_type.clone(),
                    m.text.clone(),
                ];
                if self.scope == ObservationScope::Recent {
                    if let Some(marker) = &m.inline_marker {
                        key.push(marker.clone());
                    }
                }
                key
            })
            .collect()
    }

    pub fn tail_token(&self) -> String {
        if self.partial {
            return String::new();
        }
        let Some(last) = self.messages.last() else {
            return String::new();
        };
        if last.direction != "inbound" || last.msg_type != "text" {
            return String::new();
        }
        if self.scope == ObservationScope::Recent && !self.strict_last_three() {
            return String::new();
        }
        let mut payload = Vec::with_capacity(self.messages.len() + 1);
        if self.scope == ObservationScope::Recent {
            payload.push(vec!["recent-window-v1".into(), "3".into()]);
        }
        payload.push(vec![
            self.target.context.clone(),
            self.target.name.clone(),
            self.target.subtitle.clone(),
        ]);
        payload.extend(self.keys());
        local_digest(&payload)
    }

    pub fn valid(&self, expected: &AxTarget) -> bool {
        self.target == *expected
            && !self.target.context.is_empty()
            && header_matches_target(&self.header, &self.target.name)
            && self.at_bottom
            && !self.messages.is_empty()
            && self
                .messages
                .iter()
                .all(|m| (m.direction == "inbound" || m.direction == "outbound") && !m.text.is_empty())
    }

    /// Require a non-empty continuous prefix of the new view, followed by
    /// exactly one new outgoing bubble. A cleared composer proves nothing.
    pub fn confirms(&self, previous: &AxObservation, text: &str) -> bool {
        let Some(current) = self.pinned(previous.scope) else { return false };
        let minimum = if previous.scope == ObservationScope::Recent { 3 } else { 2 };
        if previous.partial || self.target != previous.target || current.messages.len() < minimum {
            return false;
        }
        let Some(last) = current.messages.last() else {
            return false;
        };
        if last.direction != "outbound" || last.msg_type != "text" || last.text != text {
            return false;
        }
        if previous.scope == ObservationScope::Recent && self.scope == ObservationScope::Full
            && self.messages.len() > 3
        {
            let mut prior = self.clone();
            prior.messages.pop();
            let Some(visible) = prior.pinned(ObservationScope::Recent) else { return false };
            if visible.keys() != previous.keys() {
                return false;
            }
        }
        let current_keys = current.keys();
        let previous_keys = previous.keys();
        if current_keys == previous_keys {
            return false;
        }
        let overlap = &current_keys[..current_keys.len() - 1];
        if previous_keys.len() < overlap.len() {
            return false;
        }
        &previous_keys[previous_keys.len() - overlap.len()..] == overlap
    }
}

pub trait AxControls {
    fn selected(&mut self) -> Option<AxTarget>;
    fn may_act(&mut self) -> bool;
    fn composer(&mut self) -> Option<String>;
    fn has_button(&mut self) -> bool;
    fn select(&mut self, target: &AxTarget) -> bool;
    fn sample(&mut self, target: &AxTarget) -> Option<AxObservation>;
    fn write(&mut self, text: &str) -> bool;
    fn press(&mut self) -> bool;
    fn pause(&mut self);
}

fn observe(ui: &mut dyn AxControls, target: &AxTarget) -> Option<AxObservation> {
    if ui.selected().as_ref() != Some(target) {
        return None;
    }
    let value = ui.sample(target)?;
    if !value.valid(target) || ui.selected().as_ref() != Some(target) {
        return None;
    }
    Some(value)
}

fn can_leave(ui: &mut dyn AxControls, target: &AxTarget) -> bool {
    ui.may_act()
        && ui.selected().as_ref() == Some(target)
        && ui.composer().as_deref() == Some("")
        && ui.may_act()
}

fn stable_observation(ui: &mut dyn AxControls, target: &AxTarget) -> Option<AxObservation> {
    let first = observe(ui, target)?;
    if first.scope != ObservationScope::Recent {
        return Some(first);
    }
    ui.pause();
    let next = observe(ui, target)?.pinned(ObservationScope::Recent)?;
    (next.keys() == first.keys()).then_some(next)
}

pub fn guarded_read(
    ui: &mut dyn AxControls,
    target: &AxTarget,
    current_only: bool,
    restore: bool,
) -> Option<AxObservation> {
    let original = ui.selected()?;
    if original.context != target.context {
        return None;
    }
    if original == *target {
        return stable_observation(ui, target);
    }
    if current_only || !can_leave(ui, &original) {
        return None;
    }
    let prior = stable_observation(ui, &original)?;
    if prior.scope != ObservationScope::Legacy && prior.partial {
        return None;
    }
    if !can_leave(ui, &original) || !ui.select(target) {
        return None;
    }
    let mut verified: Option<AxObservation> = None;
    // The header may change before the message table repaints. Demand two
    // equal reads and refuse the previous table, even when re-labelled.
    let mut last: Option<AxObservation> = None;
    for _ in 0..8 {
        ui.pause();
        if !ui.may_act() {
            return None;
        }
        let Some(next) = observe(ui, target) else {
            last = None;
            continue;
        };
        // Compare the entire shorter suffix. A change in viewport height
        // can expose or hide earlier rows while the old table is still shown.
        if next.messages.iter().rev().zip(prior.messages.iter().rev())
            .all(|(new, old)| new.text == old.text)
        {
            last = None;
            continue;
        }
        if let Some(prev_sample) = &last {
            if prev_sample.keys() == next.keys() && prev_sample.partial == next.partial
                && prev_sample.scope == next.scope
            {
                verified = Some(next);
                break;
            }
        }
        last = Some(next);
    }
    if !restore {
        return verified;
    }
    // A successful selection request is not evidence that the previous
    // conversation is active again. Never retry a refused selection.
    if !can_leave(ui, target) || !ui.select(&original) {
        return None;
    }
    for _ in 0..8 {
        ui.pause();
        if !ui.may_act() {
            return None;
        }
        if ui.selected().as_ref() == Some(&original) {
            return verified;
        }
    }
    None
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AxSendResult {
    pub state: &'static str,
    pub code: &'static str,
}

impl AxSendResult {
    const DENIED: Self = Self { state: "not_attempted", code: "AX_RECHECK_FAILED" };
    const HOLD: Self = Self { state: "not_attempted", code: "AX_PREWRITE_HOLD" };
    const CHECK_DRAFT: Self = Self { state: "not_attempted", code: "AX_CHECK_DRAFT" };

    fn valid_tail(token: &str) -> bool {
        token.len() == 64 && token.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    }

    // A minimized window cannot verify the tail or issue a write context.
    // A hold preserves manual review only. Any later send verifies anew.
    pub fn minimized_refusal(
        args: &[String],
        epoch: Option<&str>,
        read_text: impl FnOnce() -> Option<String>,
        current: impl FnOnce(&str) -> bool,
        now: impl Fn() -> f64,
    ) -> Self {
        let changed = Self { state: "not_attempted", code: "AX_CONTEXT_CHANGED" };
        if !valid_send_arguments(args) || verified_option_index(args, "--dry-run").is_some() {
            return Self::DENIED;
        }
        let option = |name| verified_option_index(args, name).and_then(|i| args.get(i + 1)).map(String::as_str);
        let Some(epoch) = epoch.filter(|id| Some(*id) == option("--context-id")) else {
            return changed;
        };
        let Some(until) = option("--deadline-ms").and_then(|v| v.parse::<f64>().ok()) else {
            return Self::DENIED;
        };
        if !option("--expected-tail").is_some_and(Self::valid_tail)
            || args[1].trim().is_empty()
            || Self::HOLD.checking_deadline(until, now()) != Self::HOLD
            || !read_text().is_some_and(|text| !text.trim().is_empty())
        {
            return Self::DENIED;
        }
        if !current(epoch) {
            return changed;
        }
        Self::HOLD.checking_deadline(until, now())
    }

    // A partial read cannot issue a token. Still reject a known reply or
    // any visible change to the previously confirmed suffix.
    fn unmatched(view: &AxObservation, previous: Option<&AxObservation>) -> Self {
        if !view.partial || !view.messages.last().is_some_and(|m| m.direction == "inbound" && m.msg_type == "text") {
            return Self::DENIED;
        }
        if let Some(prior) = previous {
            if view.keys().iter().rev().zip(prior.keys().iter().rev()).any(|(a, b)| a != b) {
                return Self::DENIED;
            }
        }
        Self::HOLD
    }

    // may_act also rejects an expired lease. Keep its 100 ms safety margin
    // when deciding whether a pre-write refusal may be held for review.
    pub fn checking_deadline(self, deadline: f64, now: f64) -> Self {
        if self != Self::HOLD || (deadline.is_finite() && now.is_finite() && now > 0.0 && now + 100.0 < deadline) {
            self
        } else {
            Self::DENIED
        }
    }
}

pub fn guarded_send(
    ui: &mut dyn AxControls,
    target: &AxTarget,
    expected_tail: &str,
    text: &str,
    dry_run: bool,
    current_only: bool,
) -> AxSendResult {
    let unknown = AxSendResult {
        state: "unknown",
        code: "SEND_OUTCOME_UNKNOWN",
    };
    if !AxSendResult::valid_tail(expected_tail)
        || target.context.is_empty() || target.name.trim().is_empty() || text.trim().is_empty()
    {
        return AxSendResult::DENIED;
    }
    if dry_run {
        return AxSendResult {
            state: "dry_run",
            code: "AX_READ_ONLY",
        };
    }
    if !ui.may_act() {
        return AxSendResult::HOLD;
    }
    let Some(observed) = guarded_read(ui, target, current_only, false) else {
        return AxSendResult::HOLD;
    };
    let Some(previous) = observed.matching(expected_tail) else {
        return AxSendResult::unmatched(&observed, None);
    };
    if !ui.has_button() || !ui.may_act() {
        return AxSendResult::HOLD;
    }
    let Some(sample) = observe(ui, target) else {
        return AxSendResult::HOLD;
    };
    if !sample.pinned(previous.scope).is_some_and(|ready| ready.tail_token() == expected_tail) {
        return AxSendResult::unmatched(&sample, Some(&previous));
    }
    if ui.composer().as_deref() != Some("") || !ui.may_act() {
        return AxSendResult::HOLD;
    }
    // Even a failed write may have changed the draft. Do not clear it,
    // attempt another write or report a pre-write hold past this point.
    if !ui.write(text) || !ui.may_act() || !ui.has_button() {
        return AxSendResult::CHECK_DRAFT;
    }
    let Some(current) = observe(ui, target).and_then(|o| o.pinned(previous.scope)) else {
        return AxSendResult::CHECK_DRAFT;
    };
    if current.tail_token() != expected_tail
        || ui.composer().as_deref() != Some(text)
        || !ui.may_act()
    {
        return AxSendResult::CHECK_DRAFT;
    }
    if !ui.press() {
        return unknown;
    }
    for _ in 0..12 {
        ui.pause();
        if !ui.may_act() {
            return unknown;
        }
        let Some(value) = observe(ui, target) else {
            return unknown;
        };
        if value.confirms(&current, text) {
            return AxSendResult {
                state: "local_visible",
                code: "",
            };
        }
        if value.pinned(current.scope).map(|v| v.keys()) != Some(current.keys()) {
            return unknown;
        }
    }
    unknown
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scroll_bottom_needs_exact_end_or_a_consistent_non_scrollable_view() {
        use BottomIssue::*;
        assert!(BottomProof::scroll(8, 1, 100.0, 12.5).is_ok());
        assert!(BottomProof::scroll(1, 0, -1.0, 100.0).is_ok());
        for percent in [0.0, 1.0, 99.0, 99.999999] {
            assert_eq!(BottomProof::scroll(8, 1, percent, 25.0), Err(ScrolledUp));
        }
        for percent in [-1.0, -0.1, 100.000001, f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            assert_eq!(BottomProof::scroll(8, 1, percent, 25.0), Err(InvalidScroll));
        }
        for view in [-1.0, 0.0, 100.0, 100.01, f64::NAN, f64::INFINITY] {
            assert_eq!(BottomProof::scroll(8, 1, 100.0, view), Err(InvalidScroll));
        }
        for (flag, percent, view) in [
            (0, 0.0, 100.0), (0, 100.0, 100.0), (0, -1.0, 99.99),
            (0, -1.0, f64::NAN), (0, f64::NAN, 100.0), (-1, 100.0, 20.0), (2, 100.0, 20.0),
        ] {
            assert_eq!(BottomProof::scroll(8, flag, percent, view), Err(InvalidScroll));
        }
        assert_eq!(BottomProof::scroll(0, 1, 100.0, 25.0), Err(RowsUnavailable));
    }

    #[test]
    fn unavailable_scroll_or_provider_failure_never_falls_back_to_rows() {
        use BottomIssue::*;
        let uncalled = || -> Result<BottomProof, BottomIssue> { panic!("unexpected provider fallback") };
        assert_eq!(BottomProof::from_provider(None, uncalled, uncalled), Err(PatternUnavailable));
        for reason in [InvalidScroll, ScrolledUp, PatternUnavailable] {
            assert_eq!(BottomProof::from_provider(Some(true), || Err(reason), uncalled), Err(reason));
        }
        let full = || BottomProof::complete_set(1, Some(1), [Some((1, 1))]);
        assert_eq!(BottomProof::from_provider(Some(false), uncalled, full), full());
        assert_eq!(BottomProof::from_provider(Some(false), uncalled, || Err(CountUnverified)), Err(CountUnverified));
    }

    fn set_proof(rows: usize, grid: Option<i32>, end: i32, size: i32) -> Result<BottomProof, BottomIssue> {
        let sequence = (1..rows).map(|n| Some((n as i32, size))).chain([Some((end, size))]);
        BottomProof::complete_set(rows, grid, sequence)
    }

    #[test]
    fn a_materialized_subset_never_establishes_the_grid_end() {
        assert!(set_proof(8, Some(8), 8, 8).is_ok());
        assert!(set_proof(8, None, 8, 8).is_ok());
        for (loaded, grid, position, size) in [
            (8, Some(8), 8, 20), (8, Some(8), 20, 20), (8, Some(20), 8, 8),
            (8, Some(8), 7, 8), (8, Some(8), 9, 8), (8, Some(-1), 8, 8),
            (8, Some(0), 8, 8), (8, Some(8), 0, 0), (8, None, -1, -1),
            (8, None, 0, 8), (8, None, 8, 9), (8, None, 9, 9), (0, Some(0), 0, 0),
            (usize::MAX, None, -1, -1),
        ] {
            assert!(set_proof(loaded, grid, position, size).is_err());
        }
        let first = Some((1, 3));
        let middle = Some((2, 3));
        let last = Some((3, 3));
        for invalid in [
            vec![first, first, last], vec![middle, first, last],
            vec![first, None, last], vec![first, Some((2, 4)), last],
            vec![first, last], vec![first, middle, last, last],
        ] {
            assert_eq!(BottomProof::complete_set(3, Some(3), invalid), Err(BottomIssue::CountUnverified));
        }
    }

    #[test]
    fn bottom_evidence_is_anchored_to_one_pane_and_provider() {
        use BottomIssue::*;
        let first = BottomProof::scroll(8, 1, 100.0, 25.0).unwrap();
        let resized = BottomProof::scroll(8, 1, 100.0, 27.0).unwrap();
        let added = BottomProof::scroll(9, 1, 100.0, 25.0).unwrap();
        let grid = set_proof(8, Some(8), 8, 8).unwrap();
        let set = set_proof(8, None, 8, 8).unwrap();
        assert_eq!(first.recheck(first, true, true, true), Ok(()));
        assert_eq!(first.recheck(first, false, true, false), Err(SourceChanged));
        assert_eq!(first.recheck(first, true, false, true), Err(BottomChanged));
        assert_eq!(first.recheck(resized, true, true, true), Err(BottomChanged));
        assert_eq!(first.recheck(added, true, true, true), Err(BottomChanged));
        // A new bubble is possible between separate samples, never during a sample.
        assert_eq!(first.recheck(added, true, false, false), Ok(()));
        for stable in [true, false] {
            for (before, after) in [(first, grid), (first, set), (grid, first), (set, grid), (grid, set)] {
                assert_eq!(before.recheck(after, true, true, stable), Err(SourceChanged));
            }
        }
        for issue in [ScrolledUp, InvalidScroll, RowsUnavailable, PatternUnavailable,
                      CountUnverified, SourceChanged, BottomChanged, LastRowClipped] {
            let mut failure = serde_json::json!({"ok": false, "delivery_state": "unknown"});
            issue.annotate(&mut failure);
            assert_eq!(failure["observation_stage"], "message_bottom");
            assert_eq!(failure["bottom_verified"], false);
            assert_eq!(failure["delivery_state"], "unknown");
            assert_eq!(failure.as_object().unwrap().len(), 5);
            assert!(failure["observation_reason"].as_str().unwrap().chars().all(|c| c.is_ascii_lowercase() || c == '_'));
        }
    }

    #[test]
    fn minimized_send_holds_only_a_live_bound_prewrite_request() {
        use std::cell::Cell;
        let epoch = "e".repeat(64);
        let base = ["send-verified", "甲", "--subtitle", "--dry-run", "--context-id", &epoch,
            "--expected-tail", &"a".repeat(64), "--deadline-ms", "2000", "--current-only",
            "--recent-window"].map(String::from);
        let refuse = |args: &[String], text: Option<&str>, current: bool, after_check: f64| {
            let checked = Cell::new(false);
            let result = AxSendResult::minimized_refusal(args, Some(&epoch),
                || text.map(String::from),
                |id| {
                    assert_eq!(id, epoch);
                    checked.set(true);
                    current
                },
                || if checked.get() { after_check } else { 1000.0 });
            assert_eq!(result.state, "not_attempted");
            assert!(result != AxSendResult::HOLD || checked.get());
            result
        };
        let reply = Some("reply");
        assert_eq!(refuse(&base, reply, true, 1000.0), AxSendResult::HOLD);
        assert_eq!(refuse(&base, reply, false, 1000.0).code, "AX_CONTEXT_CHANGED");
        assert_eq!(refuse(&base, reply, true, 1900.0), AxSendResult::DENIED);
        for text in [None, Some(""), Some("  \n")] {
            assert_eq!(refuse(&base, text, true, 1000.0), AxSendResult::DENIED);
        }
        for probe in [None, Some("c".repeat(64))] {
            let result = AxSendResult::minimized_refusal(&base, probe.as_deref(),
                || panic!("unbound window must not read a payload"), |_| false, || 1000.0);
            assert_eq!(result.state, "not_attempted");
            assert_eq!(result.code, "AX_CONTEXT_CHANGED");
        }
        for (i, value) in [(0, "read-verified"), (1, " "), (7, "tail"), (9, "1100"), (9, "nan")] {
            let mut bad = base.clone();
            bad[i] = value.to_string();
            assert_eq!(refuse(&bad, reply, true, 1000.0), AxSendResult::DENIED);
        }
        for flag in ["--dry-run", "--recent-window", "--verified-return"] {
            let mut bad = base.to_vec();
            bad.push(flag.to_string());
            assert_eq!(refuse(&bad, reply, true, 1000.0), AxSendResult::DENIED);
        }
    }

    #[test]
    fn unsupported_dispatch_is_rejected_without_mistaking_data_for_flags() {
        let base = ["send-verified", "甲", "--subtitle", "一组", "--context-id", "epoch",
            "--expected-tail", "tail", "--deadline-ms", "1000000"].map(String::from);
        let request = |flags: &[&str]| {
            let mut args = base.to_vec();
            args.extend(flags.iter().map(|f| f.to_string()));
            args
        };
        assert!(valid_send_arguments(&base));
        assert!(valid_send_arguments(&request(&["--current-only", "--recent-window"])));
        assert!(valid_send_arguments(&request(&["--dry-run", "--limit", "20"])));
        for flags in [
            vec!["--verified-return"], vec!["--recent-window", "--verified-return"],
            vec!["--current-only", "--recent-window", "--verified-return"],
            vec!["--verified-return", "--current-only"], vec!["--verified-return=true"],
            vec!["--limit", "--verified-return"], vec!["--current-only", "--current-only"],
            vec!["--subtitle", "二组"],
        ] {
            assert!(!valid_send_arguments(&request(&flags)), "{flags:?}");
        }
        for label in ["--verified-return", "--current-only", "--dry-run", "--recent-window", "--subtitle", "--context-id"] {
            let mut named = base.clone();
            named[1] = label.into();
            named[3] = label.into();
            assert!(valid_send_arguments(&named));
            assert_eq!(verified_option_index(&named, "--subtitle"), Some(2));
            assert_eq!(verified_option_index(&named, "--context-id"), Some(4));
            assert_eq!(verified_option_index(&named, "--verified-return"), None);
            assert_eq!(verified_option_index(&named, "--current-only"), None);
            assert_eq!(verified_option_index(&named, "--dry-run"), None);
            assert!(!recent_window_requested(&named));
        }
    }

    #[test]
    fn passive_read_requires_explicit_epoch_and_unique_selected_title() {
        let epoch = "a".repeat(64);
        let args = ["read-passive", "Alice", "--subtitle", "一组", "--probe-context", &epoch, "--limit", "20"].map(String::from);
        let request = PassiveReadRequest::parse(&args).unwrap();
        for extra in ["--restore", "--current-only", "--verified-return", "--watch"] {
            let mut bad = args.to_vec();
            bad.push(extra.to_string());
            assert!(PassiveReadRequest::parse(&bad).is_none());
        }
        for (index, value) in [
            (0, "read-verified"), (1, ""), (1, " Alice"), (1, "Alice\nBob"),
            (2, "--context-id"), (3, "--watch"), (4, "--context-id"), (5, "none"),
            (6, "--archive"), (7, "0"), (7, "21"),
        ] {
            let mut bad = args.clone();
            bad[index] = value.into();
            assert!(PassiveReadRequest::parse(&bad).is_none());
        }
        assert_eq!(request.check_window(true, Some(&epoch)), Ok(()));
        assert_eq!(request.check_window(false, Some(&epoch)), Err("AX_PASSIVE_NOT_MINIMIZED"));
        assert_eq!(request.check_window(true, Some("different")), Err("AX_CONTEXT_CHANGED"));
        assert_eq!(request.check_window(true, None), Err("AX_CONTEXT_CHANGED"));
        let row = |name: &str, subtitle: &str, selected| WatchRow {
            name: name.into(), subtitle: subtitle.into(), selected, unread_count: 0, has_unread_dot: false,
        };
        let chosen = || row("Alice", "一组", true);
        assert!(request.matches(&[chosen()], "Alice"));
        assert!(!request.matches(&[], "Alice"));
        assert!(!request.matches(&[chosen()], "Bob"));
        assert!(!request.matches(&[row("Alice", "二组", true)], "Alice"));
        assert!(!request.matches(&[row("Alice", "一组", false)], "Alice"));
        assert!(!request.matches(&[chosen(), row("Bob", "", true)], "Alice"));
        assert!(!request.matches(&[chosen(), row("ALICE", "二组", false)], "Alice"));
    }

    #[test]
    fn passive_read_requires_two_identical_complete_views_without_credentials() {
        let epoch = "a".repeat(64);
        let args = ["read-passive", "甲", "--subtitle", "一组", "--probe-context", &epoch, "--limit", "3"].map(String::from);
        let request = PassiveReadRequest::parse(&args).unwrap();
        let good = AxObservation {
            target: request.target.clone(), header: "甲".into(), at_bottom: true,
            messages: vec![msg_inbound()], partial: false, scope: ObservationScope::Full,
        };
        let mut calls = 0;
        let mut pauses = 0;
        let payload = request.verify(|| { calls += 1; Ok(good.clone()) }, || pauses += 1).unwrap();
        assert_eq!((calls, pauses), (2, 1));
        assert_eq!(payload, serde_json::json!({
            "ok": true, "observe_only": true, "window_minimized": true, "probe_context_id": epoch,
            "verified": true, "at_bottom": true, "chat_name": "甲", "active_header": "甲", "subtitle": "一组",
            "messages": [{"direction": "inbound", "sender": "甲", "text": "好", "msg_type": "text", "time_text": ""}],
            "partial_window": false, "recent_window": false
        }));
        let mut marker = msg_inbound();
        marker.msg_type = "image".into();
        marker.text = "[图片]".into();
        marker.inline_marker = inline_attachment_marker("[图片]", true);
        let short = AxObservation {
            messages: vec![marker, msg_old(), msg_inbound()],
            scope: ObservationScope::Recent, ..good.clone()
        };
        let recent = request.verify(|| Ok(short.clone()), || {}).unwrap();
        assert_eq!(recent["recent_window"], true);
        assert_eq!(recent["messages"].as_array().unwrap().len(), 3);
        assert!(recent["messages"][0].get("inline_marker").is_none());
        for reason in ["scope", "time", "marker", "target", "heading", "partial", "scrolled", "legacy", "gap", "long", "opaque"] {
            let mut bad = short.clone();
            match reason {
                "scope" => bad.scope = ObservationScope::Full,
                "time" => bad.messages[2].time_text = "09:00".into(),
                "marker" => bad.messages[0].inline_marker = Some("[表情]".into()),
                "target" => bad.target.context = "different".into(),
                "heading" => bad.header = "乙".into(),
                "partial" => bad.partial = true,
                "scrolled" => bad.at_bottom = false,
                "legacy" => bad.scope = ObservationScope::Legacy,
                "gap" => { bad.messages.remove(0); },
                "long" => { bad.scope = ObservationScope::Full; bad.messages.push(msg_inbound()); },
                _ => bad.messages[0].inline_marker = None,
            }
            let mut samples = [short.clone(), bad].into_iter();
            let code = request.verify(|| Ok(samples.next().unwrap()), || {}).unwrap_err();
            assert_eq!(code, if matches!(reason, "time" | "marker" | "scope") {
                "AX_PASSIVE_UNSTABLE"
            } else { "AX_PASSIVE_OBSERVATION_INCOMPLETE" }, "{reason}");
        }
        let mut samples = [Ok(good), Err("AX_CONTEXT_CHANGED")].into_iter();
        assert_eq!(request.verify(|| samples.next().unwrap(), || {}), Err("AX_CONTEXT_CHANGED"));
    }

    #[test]
    fn current_only_send_never_selects_another_conversation() {
        for (current_only, already_selected, expected_log) in [
            (true, false, vec![]),
            (true, true, vec!["write", "press"]),
            (false, false, vec!["select-甲", "write", "press"]),
        ] {
            let mut fixture = Fixture::new();
            if !already_selected {
                fixture.current = Some(target_second());
            }
            fixture.after_press = Some(Box::new(|fx| fx.rows.push(msg_old())));
            let result = guarded_send(&mut fixture, &target_first(), &baseline_token(), "收到", false, current_only);
            assert_eq!(result.state, if expected_log.is_empty() { "not_attempted" } else { "local_visible" });
            assert_eq!(fixture.log, expected_log);
        }
    }

    #[test]
    fn recent_window_requires_three_complete_bubbles_and_two_echo_matches() {
        for command in ["read-verified", "send-verified"] {
            assert!(recent_window_requested(&[command, "甲", "--subtitle", "组", "--recent-window"].map(String::from)));
            assert!(!recent_window_requested(&[command, "--recent-window", "--subtitle", "--recent-window"].map(String::from)));
        }
        assert!(!recent_window_requested(&["chats", "--limit", "60", "--recent-window"].map(String::from)));
        let view = |messages, partial| AxObservation {
            target: target_first(),
            header: "甲".into(),
            at_bottom: true,
            messages,
            partial,
            scope: ObservationScope::Legacy,
        }.with_recent_window();
        let rows = vec![msg_old(), msg_inbound(), msg_old(), msg_inbound()];
        let full = view(rows.clone(), false);
        let recent = view(rows.clone(), true);
        assert_eq!(full.scope, ObservationScope::Full);
        assert_eq!(full.messages.len(), 4);
        assert_eq!(recent.scope, ObservationScope::Recent);
        assert_eq!(recent.messages.len(), 3);
        assert!(!recent.partial && recent.tail_token().len() == 64);
        assert_ne!(recent.tail_token(), full.tail_token());
        assert_ne!(recent.tail_token(), view(rows[1..].to_vec(), false).tail_token());
        assert_eq!(full.matching(&recent.tail_token()), Some(recent.clone()));
        assert!(recent.matching(&full.tail_token()).is_none());
        let mut opaque = msg_inbound();
        opaque.direction = "unknown".into();
        let mut image = msg_inbound();
        image.msg_type = "image".into();
        image.text = "[图片]".into();
        let mut inline = image.clone();
        inline.inline_marker = inline_attachment_marker("\u{fffc}", true);
        assert!(inline.inline_marker.is_some());
        assert!(inline_attachment_marker("\u{fffc}", false).is_none());
        assert!(inline_attachment_marker("\u{fffc}\u{fffc}", true).is_none());
        assert!(inline_attachment_marker("普通文本", true).is_none());
        let marked = view(vec![msg_old(), inline.clone(), msg_old(), msg_inbound()], true);
        assert_eq!(marked.scope, ObservationScope::Recent);
        assert!(!marked.tail_token().is_empty());
        let mut changed = inline.clone();
        changed.inline_marker = inline_attachment_marker("[图片]", true);
        assert!(view(vec![inline.clone(), msg_old(), msg_inbound(), msg_old()], false).confirms(&marked, "收到"));
        assert!(!view(vec![changed.clone(), msg_old(), msg_inbound(), msg_old()], false).confirms(&marked, "收到"));
        assert_ne!(marked.tail_token(), view(vec![changed, msg_old(), msg_inbound()], true).tail_token());
        assert!(view(vec![msg_old(), msg_inbound(), msg_old()], true).confirms(&marked, "收到"));
        let initial = view(vec![msg_inbound()], false);
        assert!(!initial.partial && !initial.tail_token().is_empty());
        assert!(view(vec![msg_inbound(), msg_old()], false).confirms(&initial, "收到"));
        for incomplete in [
            vec![msg_old(), msg_inbound()],
            vec![image.clone(), msg_old(), msg_inbound()],
            vec![msg_inbound(), inline.clone(), msg_inbound()],
            vec![msg_old(), msg_inbound(), inline],
            vec![opaque.clone(), msg_old(), msg_inbound()],
            vec![msg_old(), image, msg_inbound()],
            vec![msg_inbound(), msg_old(), opaque],
        ] {
            let result = view(incomplete, true);
            assert!(result.partial && result.tail_token().is_empty());
        }
        let mut sent = rows.clone();
        sent.push(msg_old());
        for partial in [true, false] {
            assert!(view(sent.clone(), partial).confirms(&recent, "收到"));
        }
        assert!(!view(vec![msg_inbound(), msg_old()], false).confirms(&recent, "收到"));
        assert!(!view(vec![msg_inbound(), msg_inbound(), msg_old()], false).confirms(&recent, "收到"));
        assert!(!view(vec![msg_old(), msg_old(), msg_inbound(), msg_old()], false).confirms(&recent, "收到"));
        let mut f = Fixture::new();
        f.recent_window = true;
        f.partial = true;
        f.rows = rows.clone();
        f.after_press = Some(Box::new(|fx| {
            fx.partial = false;
            fx.rows.push(msg_old());
        }));
        assert_eq!(guarded_send(&mut f, &target_first(), &recent.tail_token(), "收到", false, false).state, "local_visible");
        assert_eq!(f.log, vec!["write", "press"]);
        let mut unstable = Fixture::new();
        unstable.recent_window = true;
        unstable.partial = true;
        unstable.rows = rows;
        unstable.on_read = Some(Box::new(|fx| {
            fx.rows.push(if fx.rows.len() % 2 == 0 { msg_old() } else { msg_inbound() });
        }));
        assert!(guarded_read(&mut unstable, &target_first(), true, false).is_none());
        assert!(guarded_read(&mut unstable, &target_second(), false, true).is_none());
        assert!(unstable.log.is_empty());
        let mut partial = Fixture::new();
        partial.recent_window = true;
        partial.partial = true;
        assert!(guarded_read(&mut partial, &target_second(), false, true).is_none());
        assert!(partial.log.is_empty());

        for current in ["wider", "narrower", "lost_echo", "changed_echo"] {
            let mut fx = Fixture::new();
            fx.recent_window = true;
            fx.rows = full.messages.clone();
            fx.preparing = Some(Box::new(move |f| {
                if current == "narrower" { f.partial = true }
            }));
            fx.after_press = Some(Box::new(move |f| match current {
                "lost_echo" => f.rows = vec![msg_inbound(), msg_old()],
                "changed_echo" => f.rows = vec![msg_old(), msg_old(), msg_inbound(), msg_old()],
                _ => f.rows.push(msg_old()),
            }));
            let expected = if current == "narrower" { full.tail_token() } else { recent.tail_token() };
            let result = guarded_send(&mut fx, &target_first(), &expected, "收到", false, false);
            if current == "narrower" {
                assert_eq!(result.state, "not_attempted");
                assert!(fx.log.is_empty());
            } else {
                assert_eq!(result.state, if current == "wider" { "local_visible" } else { "unknown" });
                assert_eq!(fx.log, vec!["write", "press"]);
            }
        }
    }

    #[test]
    fn sidebar_uses_structure_instead_of_height() {
        let nav = SidebarEvidence { text_rows: 0, layered_rows: 0, selected_rows: 0, right_pane: true };
        let chat = SidebarEvidence { text_rows: 8, layered_rows: 7, selected_rows: 1, right_pane: true };
        let messages = SidebarEvidence { text_rows: 6, layered_rows: 3, selected_rows: 0, right_pane: false };
        let offscreen = SidebarEvidence { text_rows: 8, layered_rows: 8, selected_rows: 0, right_pane: true };
        let selected_only = SidebarEvidence { text_rows: 1, layered_rows: 0, selected_rows: 1, right_pane: false };
        let single_line = SidebarEvidence { text_rows: 8, layered_rows: 0, selected_rows: 1, right_pane: true };
        assert_eq!(sidebar_index(&[nav, chat, messages]), Some(1));
        assert_eq!(sidebar_index(&[offscreen, nav]), Some(0));
        assert_eq!(sidebar_index(&[chat, chat]), None);
        assert_eq!(sidebar_index(&[selected_only]), None);
        assert_eq!(sidebar_index(&[offscreen, single_line]), None);
        assert_eq!(sidebar_index(&[offscreen, single_line, chat]), Some(2));
        assert_eq!(sidebar_index(&[nav, messages]), None);
        assert_eq!(sidebar_index(&[nav]), None);
        assert_eq!(sidebar_index(&[]), None);
    }

    #[test]
    fn minimized_watch_exposes_only_sidebar_metadata() {
        let args = ["chats", "--limit", "60", "--watch"].map(String::from);
        assert!(is_minimized_watch(&args, true));
        assert!(!is_minimized_watch(&args, false));
        assert!(!is_minimized_watch(&["chats".into()], true));
        for cmd in ["status", "inspect", "read-verified", "send-verified"] {
            assert!(!is_minimized_watch(&[cmd.into(), "--watch".into()], true));
        }
        let row = Rect::new(8.0, 12.0, 292.0, 60.0);
        assert!(watch_header_frame(Rect::new(65.0, 20.0, 85.0, 18.0), row));
        for frame in [Rect::new(65.0, 44.0, 85.0, 18.0), row, Rect::NULL] {
            assert!(!watch_header_frame(frame, row));
        }
        let probe = local_digest(&[vec!["test".into(), "pid".into(), "start".into(), "window".into()]]);
        let empty = minimized_watch_snapshot(&probe, None);
        assert_eq!(empty["chat_list_found"], false);
        assert_eq!(empty["chats"], serde_json::json!([]));
        let item = WatchRow {
            name: "甲".into(), subtitle: "一组".into(), selected: true,
            unread_count: 2, has_unread_dot: false,
        };
        assert_eq!(minimized_watch_snapshot(&probe, Some(vec![item])), serde_json::json!({
            "ok": true, "window_minimized": true, "observe_only": true,
            "probe_context_id": probe, "chat_list_found": true,
            "chats": [{"name": "甲", "subtitle": "一组", "selected": true,
                       "unread_count": 2, "has_unread_dot": false}]
        }));
    }

    #[test]
    fn watch_diagnostics_never_authorize_a_switch() {
        use WatchComposer::*;
        let state = |rows: &[(&str, bool)], header: &str, input, messages| {
            watch_anchor_state(rows, header, input, messages, || panic!("not a ready anchor"))
        };
        let active = &[("甲", true)];
        assert_eq!(state(&[("甲", false)], "甲", Empty, true), "no_selection");
        assert_eq!(state(&[("甲", true), ("乙", true)], "甲", Empty, true), "ambiguous");
        assert_eq!(state(&[("甲", true), ("甲", false)], "甲", Empty, true), "ambiguous");
        assert_eq!(state(active, "", Empty, true), "unverified");
        assert_eq!(state(active, "甲", Missing, true), "no_composer");
        assert_eq!(state(active, "甲", Draft, true), "draft");
        assert_eq!(state(active, "甲", Unknown, true), "unverified");
        assert_eq!(state(active, "甲", Empty, false), "no_messages");
        assert_eq!(watch_anchor_state(active, "甲", Empty, true, || false), "ready");
        assert_eq!(watch_anchor_state(active, "甲", Empty, true, || true), "not_at_bottom");

        for draft in [None, Some("合成草稿".into())] {
            let mut f = Fixture::new();
            f.draft = draft;
            assert!(guarded_read(&mut f, &target_second(), false, true).is_none());
            assert!(guarded_read(&mut f, &target_first(), true, false).is_some());
            assert!(f.log.is_empty());
        }
    }

    #[test]
    fn watch_only_flags_known_scroll_or_clipping() {
        use BottomIssue::*;
        let clip = Rect::new(30.0, 10.0, 400.0, 200.0);
        let end = Rect::new(30.0, 170.0, 400.0, 40.0);
        let clipped = Rect::new(30.0, 171.0, 400.0, 40.0);
        let bottom = BottomProof::scroll(3, 1, 100.0, 25.0);
        let higher = BottomProof::scroll(3, 1, 99.99, 25.0);
        assert!(watch_off_bottom(clip, higher, || panic!("scroll already conclusive")));
        assert!(watch_off_bottom(clip, bottom, || Some(clipped)));
        assert!(watch_off_bottom(clip, Err(PatternUnavailable), || Some(clipped)));
        assert!(watch_off_bottom(clip, bottom, || Some(Rect::new(429.0, 220.0, 80.0, 40.0))));
        assert!(!watch_off_bottom(Rect::NULL, bottom, || Some(end)));
        // A wide row, a clipped top or a different column do not imply scrolling up.
        for row in [
            Rect::new(29.0, 170.0, 420.0, 40.0),
            Rect::new(30.0, 5.0, 400.0, 205.0),
            Rect::new(430.0, 171.0, 30.0, 40.0),
            Rect::new(0.0, 171.0, 30.0, 40.0),
            Rect::new(50.0, 210.0, 0.0, 10.0),
        ] {
            assert!(!watch_off_bottom(clip, bottom, || Some(row)), "{row:?}");
        }
        for scroll in [
            bottom, BottomProof::scroll(3, 0, -1.0, 100.0), BottomProof::scroll(3, 1, 50.0, 100.0),
            Err(PatternUnavailable), Err(CountUnverified), Err(RowsUnavailable),
        ] {
            for row in [None, Some(Rect::NULL), Some(end)] {
                assert!(!watch_off_bottom(clip, scroll, || row));
            }
        }
    }

    fn target_first() -> AxTarget {
        AxTarget {
            context: "one".into(),
            name: "甲".into(),
            subtitle: "一组".into(),
        }
    }

    fn target_second() -> AxTarget {
        AxTarget {
            context: "one".into(),
            name: "乙".into(),
            subtitle: String::new(),
        }
    }

    fn msg_inbound() -> ParsedMessage {
        ParsedMessage {
            direction: "inbound".into(),
            sender: "甲".into(),
            text: "好".into(),
            msg_type: "text".into(),
            time_text: String::new(),
            inline_marker: None,
        }
    }

    fn msg_old() -> ParsedMessage {
        ParsedMessage {
            direction: "outbound".into(),
            sender: "Me".into(),
            text: "收到".into(),
            msg_type: "text".into(),
            time_text: String::new(),
            inline_marker: None,
        }
    }

    fn baseline_token() -> String {
        AxObservation {
            target: target_first(),
            header: "甲".into(),
            at_bottom: true,
            messages: vec![msg_old(), msg_inbound()],
            partial: false,
            scope: ObservationScope::Legacy,
        }
        .tail_token()
    }

    struct Fixture {
        current: Option<AxTarget>,
        active: bool,
        draft: Option<String>,
        wrong_header: bool,
        at_bottom: bool,
        recent_window: bool,
        partial: bool,
        can_send: bool,
        write_result: bool,
        press_result: bool,
        rows: Vec<ParsedMessage>,
        other_rows: Vec<ParsedMessage>,
        log: Vec<String>,
        block_return: bool,
        ignore_return: bool,
        stale_reads_remaining: usize,
        after_write: Option<Box<dyn FnMut(&mut Fixture)>>,
        after_press: Option<Box<dyn FnMut(&mut Fixture)>>,
        on_read: Option<Box<dyn FnMut(&mut Fixture)>>,
        preparing: Option<Box<dyn FnMut(&mut Fixture)>>,
    }

    impl Fixture {
        fn new() -> Self {
            Self {
                current: Some(target_first()),
                active: true,
                draft: Some(String::new()),
                wrong_header: false,
                at_bottom: true,
                recent_window: false,
                partial: false,
                can_send: true,
                write_result: true,
                press_result: true,
                rows: vec![msg_old(), msg_inbound()],
                other_rows: vec![ParsedMessage {
                    sender: "乙".into(), text: "另一条".into(), ..msg_inbound()
                }],
                log: Vec::new(),
                block_return: false,
                ignore_return: false,
                stale_reads_remaining: 0,
                after_write: None,
                after_press: None,
                on_read: None,
                preparing: None,
            }
        }

        fn send(&mut self, dry: bool) -> AxSendResult {
            guarded_send(self, &target_first(), &baseline_token(), "收到", dry, false)
        }
    }

    impl AxControls for Fixture {
        fn selected(&mut self) -> Option<AxTarget> {
            self.current.clone()
        }

        fn may_act(&mut self) -> bool {
            self.active
        }

        fn composer(&mut self) -> Option<String> {
            self.draft.clone()
        }

        fn has_button(&mut self) -> bool {
            if let Some(mut cb) = self.preparing.take() {
                cb(self);
                self.preparing = Some(cb);
            }
            self.can_send
        }

        fn select(&mut self, target: &AxTarget) -> bool {
            self.log.push(format!("select-{}", target.name));
            if *target == target_second() && self.block_return {
                return false;
            }
            if *target == target_second() && self.ignore_return {
                return true;
            }
            self.current = Some(target.clone());
            true
        }

        fn sample(&mut self, _target: &AxTarget) -> Option<AxObservation> {
            let actual = self.current.clone()?;
            if let Some(mut cb) = self.on_read.take() {
                cb(self);
                self.on_read = Some(cb);
            }
            let messages = if actual == target_first() {
                if self.stale_reads_remaining > 0 {
                    self.stale_reads_remaining -= 1;
                    self.other_rows.clone()
                } else {
                    self.rows.clone()
                }
            } else {
                self.other_rows.clone()
            };
            let observation = AxObservation {
                header: if self.wrong_header {
                    "甲@公司".into()
                } else {
                    actual.name.clone()
                },
                target: actual,
                at_bottom: self.at_bottom,
                messages,
                partial: self.partial,
                scope: ObservationScope::Legacy,
            };
            Some(if self.recent_window { observation.with_recent_window() } else { observation })
        }

        fn write(&mut self, text: &str) -> bool {
            self.log.push("write".into());
            self.draft = Some(text.to_string());
            if let Some(mut cb) = self.after_write.take() {
                cb(self);
                self.after_write = Some(cb);
            }
            self.write_result
        }

        fn press(&mut self) -> bool {
            self.log.push("press".into());
            self.draft = Some(String::new());
            if let Some(mut cb) = self.after_press.take() {
                cb(self);
                self.after_press = Some(cb);
            }
            self.press_result
        }

        fn pause(&mut self) {}
    }

    #[test]
    fn test_window_and_process_uniqueness() {
        let s = |v: &[&str]| Some(v.iter().map(|x| x.to_string()).collect::<Vec<_>>());
        assert_eq!(readable_wecom_index(&[s(&["企业微信", "浮窗"]), s(&[])], false), Some(0));
        assert_eq!(readable_wecom_index(&[s(&[]), s(&["WeCom"])], false), Some(1));
        assert_eq!(readable_wecom_index(&[s(&["企业微信"]), s(&[])], true), None);
        assert_eq!(readable_wecom_index(&[s(&["企业微信"]), None], false), None);
        assert_eq!(readable_wecom_index(&[s(&["企业微信"]), s(&["WeCom"])], false), None);
        assert_eq!(readable_wecom_index(&[s(&["企业微信"]), s(&["浮窗"])], false), None);
        assert_eq!(readable_wecom_index(&[s(&[]), s(&[])], false), None);
        assert_eq!(readable_wecom_index(&[s(&["企业微信", "WeCom"]), s(&[])], false), None);
        assert_eq!(readable_wecom_index(&[s(&["WeWork"])], true), Some(0));

        assert_eq!(unique_main_window_index(&["菜单".into(), "企业微信".into()]), Some(1));
        assert_eq!(unique_main_window_index(&["企业微信".into(), "WeCom".into()]), None);
        assert_eq!(unique_main_window_index(&["企业微信 - 第二窗口".into()]), None);
    }

    #[test]
    fn a_preview_or_badge_alone_cannot_identify_a_conversation() {
        assert_eq!(sidebar_fallback("1", "1"), None);
        assert_eq!(sidebar_fallback("3 条未读", ""), None);
        assert_eq!(sidebar_fallback("Preview", "Preview"), None);
        assert_eq!(sidebar_fallback(", orphan", ""), None);
        assert_eq!(sidebar_fallback("0", ""), None);
        assert_eq!(sidebar_fallback("99999", ""), None);
        assert_eq!(sidebar_fallback("Alpha, 1", ""), Some(("Alpha", "1")));
        assert_eq!(sidebar_fallback("Alpha, x,y", ""), Some(("Alpha", "x,y")));
    }

    #[test]
    fn numeric_previews_are_not_badges_and_ambiguous_evidence_never_unlocks_archive() {
        use SidebarBadge::{Count, Dot, Other, Preview, Uncertain};
        use SidebarRole::{Button, Image, Text};
        let row = Rect::new(8.0, 12.0, 292.0, 64.0);
        let top = Rect::new(40.0, 17.0, 20.0, 16.0);
        let preview = Rect::new(78.0, 49.0, 20.0, 16.0);
        for text in ["0", "99999", "Preview"] {
            assert_eq!(sidebar_badge(Text, text, preview, row), Preview);
        }
        for (text, count) in [("1", 1), ("99+", 99), ("3 条未读", 3)] {
            assert_eq!(sidebar_badge(Text, text, top, row), Count(count));
            assert_eq!(sidebar_badge(Text, text, preview, row), Preview);
            assert_eq!(sidebar_badge(Text, text, Rect { width: 130.0, ..preview }, row), Preview);
            assert_eq!(sidebar_badge(Image, text, preview, row), Count(count));
            assert_eq!(sidebar_badge(Button, text, preview, row), Count(count));
            assert_eq!(sidebar_badge(Text, text, Rect::NULL, row), Uncertain);
        }
        assert_eq!(sidebar_badge(Text, "5", Rect::new(0.0, 14.0, 12.0, 12.0), row), Uncertain);
        assert_eq!(sidebar_badge(Button, "", Rect::new(40.0, 15.0, 8.0, 8.0), row), Dot);
        assert_eq!(sidebar_badge(Button, "", Rect::new(22.0, 16.0, 40.0, 40.0), row), Uncertain);
        assert_eq!(sidebar_badge(Image, "", top, row), Other);
        assert!(!is_unread_dot(20.0, 40.0, 40.0, ""));
        assert!(!archive_may_select(0, false, true));
    }

    #[test]
    fn test_header_time_status_and_badges() {
        for bad in ["", "甲 乙", "甲@公司", "甲（其他）", "甲(5)丙", "乙"] {
            assert!(!header_matches_target(bad, "甲"));
        }
        assert!(header_matches_target("甲", "甲"));
        assert!(header_matches_target(" 甲 ", "甲"));

        assert!(!status_reads_window(&["status".into(), "--prompt".into()]));
        assert!(!status_reads_window(&["status".into(), "--permission-only".into()]));
        assert!(status_reads_window(&["status".into()]));

        assert!(is_time_like_text("12:30"));
        assert!(is_time_like_text("9:05"));
        assert!(is_time_like_text("昨天 15:30"));
        assert!(is_time_like_text("星期三 08:15"));
        assert!(is_time_like_text("周日"));
        assert!(is_time_like_text("Yesterday 10:00"));
        assert!(is_time_like_text("2026-12-30 14:20"));
        assert!(is_time_like_text("2026年12月30日 09:00"));
        assert!(is_time_like_text("12月30日"));
        assert!(!is_time_like_text("合成内容"));
        assert!(!is_time_like_text(""));
        assert!(!is_time_like_text("2026-12-30 14:20:00 extra long text"));

        assert!(archive_may_select(0, false, false));
        assert!(!archive_may_select(1, false, false));
        assert!(!archive_may_select(0, true, false));

        assert!(is_unread_dot(36.0, 8.0, 8.0, ""));
        assert!(!is_unread_dot(144.0, 8.0, 8.0, ""));
        assert!(!is_unread_dot(20.0, 8.0, 8.0, "2"));
    }

    #[test]
    fn test_geometry_bubble_and_media_classification() {
        assert!(standalone_image_allowed(true, 1, 2, 1));
        assert!(standalone_image_allowed(true, 1, 1, 0));
        assert!(!standalone_image_allowed(false, 1, 2, 1));
        assert!(!standalone_image_allowed(true, 2, 2, 0));
        assert!(!standalone_image_allowed(true, 1, 2, 0));

        let image_pane = Rect::new(0.0, 0.0, 1415.0, 777.0);
        let media = |x: f64, y: f64, w: f64, h: f64, top: f64, rh: f64| {
            image_bubble_side(
                Rect::new(x, y, w, h),
                Rect::new(0.0, top, 1415.0, rh),
                image_pane,
            )
        };
        assert_eq!(media(15.0, -20.0, 122.0, 122.0, -27.0, 136.0), Some("inbound"));
        assert_eq!(media(15.0, 336.0, 83.0, 122.0, 297.0, 168.0), Some("inbound"));
        assert_eq!(media(15.0, 628.0, 122.0, 122.0, 621.0, 156.0), Some("inbound"));
        assert_eq!(media(1278.0, 628.0, 122.0, 122.0, 621.0, 156.0), Some("outbound"));
        assert_eq!(media(15.0, 628.0, 16.0, 16.0, 621.0, 156.0), None);
        assert_eq!(media(640.0, 628.0, 122.0, 122.0, 621.0, 156.0), None);
        assert_eq!(media(15.0, 310.0, 122.0, 122.0, 621.0, 156.0), None);
        assert_eq!(media(15.0, -120.0, 122.0, 122.0, -127.0, 136.0), None);

        let view = Rect::new(0.0, 0.0, 1415.0, 793.0);
        let static_clock = Rect::new(677.0, -63.0, 61.0, 18.0);
        let inbound_clock = Rect::new(26.0, 233.0, 42.0, 22.0);
        assert!(inline_time_label(static_clock, view, "昨天 15:30", true, -23.0));
        assert!(!inline_time_label(static_clock, view, "12:30", false, -23.0));
        assert!(!inline_time_label(static_clock, view, "合成内容", true, -23.0));
        assert!(!inline_time_label(inbound_clock, view, "12:30", true, 268.0));
        assert!(!inline_time_label(static_clock, view, "12:30", true, -60.0));
        assert_eq!(classify_bubble(inbound_clock, view, "12:30"), "inbound");
        assert_eq!(
            classify_bubble(Rect::new(110.0, 337.0, 1279.0, 44.0), view, "合成文本"),
            "outbound"
        );

        let pane = Rect::new(50.0, 30.0, 500.0, 300.0);
        assert_eq!(pane.area(), 150000.0);
        assert_eq!(Rect::NULL.area(), 0.0);
        let clip = pane.intersection(Rect::new(60.0, 100.0, 200.0, 120.0));
        assert!(sidebar_row_visible(Rect::new(60.0, 102.0, 200.0, 52.0), clip));
        for y in [40.0, 80.0, 201.0, 250.0] {
            assert!(!sidebar_row_visible(Rect::new(60.0, y, 200.0, 52.0), clip));
        }
        assert!(!sidebar_row_visible(pane, Rect::NULL));

        let side = |x: f64, w: f64, text: &str| {
            classify_bubble(Rect::new(x, 55.0, w, 25.0), pane, text)
        };
        assert_eq!(side(70.0, 50.0, "好"), "inbound");
        assert_eq!(side(450.0, 50.0, "好"), "outbound");
        assert_eq!(side(275.0, 50.0, "好"), "unknown");
        assert_eq!(side(50.0, 0.0, "好"), "unknown");
        assert_eq!(side(0.0, 100.0, "好"), "unknown");
        assert_eq!(side(275.0, 50.0, "12:30"), "divider");
        assert_eq!(side(70.0, 50.0, "12:30"), "inbound");

        assert!(readable_composer(None, true, true, true, true));
        assert!(!readable_composer(None, true, true, true, false));
        assert!(!readable_composer(None, false, true, true, true));
        assert!(!readable_composer(Some(false), true, true, true, true));
    }

    #[test]
    fn test_message_tail_and_token_determinism() {
        let mut tail = MessageTail::new();
        tail.time = "12:30".into();
        tail.rows.push(msg_old());
        assert!(!tail.cut_before_unreadable(false, 5));
        assert!(tail.cut_before_unreadable(true, 5));
        assert!(tail.time.is_empty() && tail.rows.is_empty() && tail.is_partial());
        assert!(tail.window(20).is_none());
        tail.rows.push(msg_inbound());
        let (rows, is_partial) = tail.window(20).unwrap();
        let obs = AxObservation {
            target: target_first(),
            header: "甲".into(),
            at_bottom: true,
            messages: rows,
            partial: is_partial,
            scope: ObservationScope::Legacy,
        };
        assert!(obs.valid(&target_first()));
        assert_eq!(obs.messages.len(), 1);
        assert!(obs.tail_token().is_empty());
        tail.rows.push(msg_old());
        tail.time = "11:30".into();
        assert!(tail.cut_before_unreadable(true, 2));
        tail.rows.extend([msg_inbound(), msg_inbound()]);
        let (suffix, partial) = tail.window(20).unwrap();
        assert!(partial && suffix.len() == 2 && tail.time.is_empty());
        assert!(!tail.cut_before_unreadable(true, 0));
        assert!(tail.window(20).is_none());

        let t1 = baseline_token();
        let t2 = baseline_token();
        assert_eq!(t1.len(), 64);
        assert_eq!(t1, t2);
    }

    #[test]
    fn resized_prior_table_cannot_authorize_reads_or_writes() {
        let same_body = || ParsedMessage {
            sender: "乙".into(), time_text: "10:00".into(), ..msg_inbound()
        };
        let three = || vec![same_body(), msg_old(), same_body()];
        let pair = || vec![msg_old(), msg_inbound()];
        for (prior, target, short_prior, short_target) in [
            (three(), pair(), true, false),
            (three(), pair(), false, false),
            (vec![same_body()], pair(), false, false),
            (vec![msg_old(), same_body()], vec![msg_inbound(), msg_old(), msg_inbound()], false, true),
        ] {
            let mut f = Fixture::new();
            f.current = Some(target_second());
            f.other_rows = prior;
            f.rows = target.clone();
            f.recent_window = true;
            f.on_read = Some(Box::new(move |fx| {
                fx.partial = if fx.current == Some(target_second()) { short_prior } else { short_target };
            }));
            assert!(guarded_read(&mut f, &target_first(), false, true).is_none(),
                "repainted old table must not authorize a read");
            assert_eq!(f.current, Some(target_second()));
            assert_eq!(f.log, vec!["select-甲", "select-乙"]);
            let proof = AxObservation {
                target: target_first(), header: "甲".into(), at_bottom: true, messages: target,
                partial: short_target, scope: ObservationScope::Legacy,
            }.with_recent_window().tail_token();
            assert!(!proof.is_empty());
            f.log.clear();
            let send = guarded_send(&mut f, &target_first(), &proof, "收到", false, false);
            assert_eq!(send.state, "not_attempted");
            assert_eq!(f.log, vec!["select-甲"]);
        }
        let mut f = Fixture::new();
        f.current = Some(target_second());
        f.other_rows = three();
        f.recent_window = true;
        let mut reads = 0;
        f.on_read = Some(Box::new(move |fx| {
            if fx.current == Some(target_first()) {
                reads += 1;
                if reads > 2 { fx.rows = vec![msg_inbound(), msg_inbound()]; }
            }
        }));
        let read = guarded_read(&mut f, &target_first(), false, true).unwrap();
        assert_eq!(read.messages, vec![msg_inbound(), msg_inbound()]);
        assert_eq!(f.current, Some(target_second()));
    }

    #[test]
    fn test_guarded_read_stale_table_rejection_and_restore() {
        let mut f = Fixture::new();
        f.current = Some(target_second());
        f.stale_reads_remaining = 2;
        let read = guarded_read(&mut f, &target_first(), false, true);
        assert_eq!(read.as_ref().map(AxObservation::tail_token), Some(baseline_token()));
        assert_eq!(f.log, vec!["select-甲", "select-乙"]);

        // Refused or ignored return must fail closed
        for refused in [true, false] {
            let mut f = Fixture::new();
            f.current = Some(target_second());
            f.block_return = refused;
            f.ignore_return = !refused;
            assert!(guarded_read(&mut f, &target_first(), false, true).is_none());
            assert_eq!(f.log, vec!["select-甲", "select-乙"]);
        }

        // User takeover during read stops before restore
        for takeover in ["active", "draft", "user", "none"] {
            let mut f = Fixture::new();
            f.current = Some(target_second());
            let kind = takeover.to_string();
            f.on_read = Some(Box::new(move |fx| {
                if fx.current.as_ref() != Some(&target_first()) {
                    return;
                }
                match kind.as_str() {
                    "active" => fx.current = None,
                    "user" => fx.active = false,
                    "draft" => fx.draft = Some("我的草稿".into()),
                    _ => {}
                }
            }));
            let read = guarded_read(&mut f, &target_first(), false, true);
            if takeover == "none" {
                assert_eq!(read.as_ref().map(AxObservation::tail_token), Some(baseline_token()));
                assert_eq!(f.log, vec!["select-甲", "select-乙"]);
            } else {
                assert_eq!(f.log, vec!["select-甲"]);
                assert!(read.is_none());
            }
        }
    }

    #[test]
    fn losing_the_bottom_stops_the_next_action_and_never_confirms_a_send() {
        for recent in [false, true] {
            let mut read = Fixture::new();
            read.recent_window = recent;
            read.at_bottom = false;
            assert!(guarded_read(&mut read, &target_first(), true, false).is_none());
            assert!(guarded_read(&mut read, &target_second(), false, true).is_none());
            assert!(read.log.is_empty());
            for (stage, state, expected) in [
                ("preflight", "not_attempted", vec![]),
                ("before_write", "not_attempted", vec![]),
                ("after_write", "not_attempted", vec!["write"]),
                ("after_press", "unknown", vec!["write", "press"]),
            ] {
                let mut f = Fixture::new();
                f.recent_window = recent;
                f.partial = recent;
                if recent { f.rows.insert(0, msg_inbound()); }
                let token = f.sample(&target_first()).unwrap().tail_token();
                assert!(!token.is_empty());
                match stage {
                    "preflight" => f.at_bottom = false,
                    "before_write" => f.preparing = Some(Box::new(|fx| fx.at_bottom = false)),
                    "after_write" => f.after_write = Some(Box::new(|fx| fx.at_bottom = false)),
                    _ => f.after_press = Some(Box::new(|fx| {
                        fx.rows.push(msg_old());
                        fx.at_bottom = false;
                    })),
                }
                let result = guarded_send(&mut f, &target_first(), &token, "收到", false, true);
                assert_eq!(result.state, state, "{stage}");
                assert_eq!(f.log, expected, "{stage}");
            }
        }
    }

    #[test]
    fn hold_ends_before_the_first_write_attempt() {
        let mut idle = Fixture::new();
        idle.active = false;
        let held = idle.send(false);
        assert_eq!(held.checking_deadline(1101.0, 1000.0).code, "AX_PREWRITE_HOLD");
        for (deadline, now) in [
            (1100.0, 1000.0), (900.0, 1000.0), (f64::INFINITY, 1000.0), (1200.0, f64::NAN), (1200.0, 0.0),
        ] {
            let result = held.checking_deadline(deadline, now);
            assert_eq!((result.state, result.code), ("not_attempted", "AX_RECHECK_FAILED"));
        }
        let token = baseline_token();
        for (expected, text) in [("", "收到"), ("bad-token", "收到"), (&token[..], "  ")] {
            let mut f = Fixture::new();
            f.active = false;
            let result = guarded_send(&mut f, &target_first(), expected, text, false, false);
            assert_eq!((result.state, result.code), ("not_attempted", "AX_RECHECK_FAILED"));
            assert!(f.log.is_empty());
        }
        for reason in ["lost", "draft", "user", "partial", "changed", "outbound", "partial_reply", "partial_changed"] {
            let mut f = Fixture::new();
            f.preparing = Some(Box::new(move |fx| match reason {
                "lost" => fx.at_bottom = false,
                "draft" => fx.draft = Some("使用者文字".into()),
                "user" => fx.active = false,
                "partial" => fx.partial = true,
                "changed" => fx.rows.push(msg_inbound()),
                "partial_reply" => { fx.partial = true; fx.rows.push(msg_old()); }
                "partial_changed" => { fx.partial = true; fx.rows = fx.other_rows.clone(); }
                _ => fx.rows.push(msg_old()),
            }));
            let result = f.send(false);
            let code = if matches!(reason, "changed" | "outbound" | "partial_reply" | "partial_changed") {
                "AX_RECHECK_FAILED"
            } else {
                "AX_PREWRITE_HOLD"
            };
            assert_eq!((result.state, result.code), ("not_attempted", code), "{reason}");
            assert!(f.log.is_empty());
        }
        for replied in [false, true] {
            let mut f = Fixture::new();
            f.partial = true;
            if replied { f.rows.push(msg_old()); }
            let result = f.send(false);
            assert_eq!(result.code, if replied { "AX_RECHECK_FAILED" } else { "AX_PREWRITE_HOLD" });
            assert!(f.log.is_empty());
        }
        let mut failed = Fixture::new();
        failed.write_result = false;
        failed.after_write = Some(Box::new(|fx| fx.draft = Some("人工修改".into())));
        let written = failed.send(false);
        assert_eq!((written.state, written.code), ("not_attempted", "AX_CHECK_DRAFT"));
        assert_eq!(written.checking_deadline(900.0, 1000.0), written);
        assert_eq!(failed.log, vec!["write"]);
        assert_eq!(failed.draft.as_deref(), Some("人工修改"));
        let mut pressed = Fixture::new();
        pressed.press_result = false;
        let result = pressed.send(false);
        assert_eq!((result.state, result.code), ("unknown", "SEND_OUTCOME_UNKNOWN"));
        assert_eq!(result.checking_deadline(900.0, 1000.0), result);
        assert_eq!(pressed.log, vec!["write", "press"]);
    }

    #[test]
    fn test_guarded_send_invariants() {
        // Pre-write blockers must never touch composer or button
        for reason in [
            "context", "selected", "user", "other", "empty", "draft", "unknown", "header",
            "bottom", "new", "reply", "button", "direction",
        ] {
            let mut f = Fixture::new();
            match reason {
                "context" => {
                    f.current = Some(AxTarget {
                        context: "two".into(),
                        name: "甲".into(),
                        subtitle: "一组".into(),
                    })
                }
                "selected" => f.current = None,
                "user" => f.active = false,
                "other" => {
                    f.current = Some(target_second());
                    f.active = false;
                }
                "empty" => f.draft = Some(" ".into()),
                "draft" => f.draft = Some("私有草稿".into()),
                "unknown" => f.draft = None,
                "header" => f.wrong_header = true,
                "bottom" => f.at_bottom = false,
                "new" => f.rows.push(msg_inbound()),
                "reply" => f.rows.push(msg_old()),
                "button" => f.can_send = false,
                _ => f.rows.push(ParsedMessage {
                    direction: "unknown".into(),
                    sender: String::new(),
                    text: "居中".into(),
                    msg_type: "text".into(),
                    time_text: String::new(),
                    inline_marker: None,
                }),
            }
            let res = f.send(false);
            assert_eq!(res.state, "not_attempted", "reason={reason}");
            let code = if matches!(reason, "new" | "reply") { "AX_RECHECK_FAILED" } else { "AX_PREWRITE_HOLD" };
            assert_eq!(res.code, code, "reason={reason}");
            assert!(f.log.is_empty(), "reason={reason}");
        }

        // Post-write drift returns AX_CHECK_DRAFT and never clears user draft
        for reason in ["input", "changed", "moved", "new", "button", "unknown"] {
            let mut f = Fixture::new();
            let r = reason.to_string();
            f.after_write = Some(Box::new(move |fx| match r.as_str() {
                "input" => fx.active = false,
                "changed" => fx.draft = Some("人改过".into()),
                "moved" => fx.current = Some(target_second()),
                "new" => fx.rows.push(msg_inbound()),
                "button" => fx.can_send = false,
                _ => fx.draft = None,
            }));
            let res = f.send(false);
            assert_eq!(res.state, "not_attempted", "reason={reason}");
            assert_eq!(res.code, "AX_CHECK_DRAFT", "reason={reason}");
            assert_eq!(f.log, vec!["write"], "reason={reason}");
            if reason == "changed" {
                assert_eq!(f.draft.as_deref(), Some("人改过"));
            }
        }

        // Dry run performs zero actions
        let mut dry = Fixture::new();
        dry.current = Some(target_second());
        let res = dry.send(true);
        assert_eq!(res.state, "dry_run");
        assert_eq!(res.code, "AX_READ_ONLY");
        assert!(dry.log.is_empty());

        // Post-press confirmation vs unknown
        for reply in ["none", "changed", "new", "wrong", "old", "other", "incoming"] {
            let mut f = Fixture::new();
            let r = reply.to_string();
            f.after_press = Some(Box::new(move |fx| match r.as_str() {
                "new" => fx.rows.push(msg_old()),
                "changed" => fx.rows = vec![msg_inbound(), msg_old()],
                "wrong" => fx.rows.push(ParsedMessage {
                    direction: "outbound".into(),
                    sender: "Me".into(),
                    text: "其他".into(),
                    msg_type: "text".into(),
                    time_text: String::new(),
                    inline_marker: None,
                }),
                "old" => fx.rows = vec![msg_old()],
                "other" => fx.current = Some(target_second()),
                "incoming" => fx.rows.push(msg_inbound()),
                _ => {}
            }));
            let res = f.send(false);
            let expected = if reply == "new" || reply == "changed" {
                "local_visible"
            } else {
                "unknown"
            };
            assert_eq!(res.state, expected, "reply={reply}");
            assert_eq!(f.log, vec!["write", "press"], "reply={reply}");
        }
    }
}
