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

pub fn status_reads_window(arguments: &[String]) -> bool {
    !arguments
        .iter()
        .any(|a| a == "--prompt" || a == "--permission-only")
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

    pub fn cut_before_unreadable(&mut self, allow_partial: bool) -> bool {
        if !allow_partial {
            return false;
        }
        self.rows.clear();
        self.time.clear();
        self.partial = true;
        true
    }

    pub fn window(&self, limit: usize) -> Option<(Vec<ParsedMessage>, bool)> {
        if self.rows.is_empty() || limit == 0 {
            return None;
        }
        let start = self.rows.len().saturating_sub(limit);
        Some((self.rows[start..].to_vec(), self.partial))
    }
}

/// A silent conversation may have a small, unlabelled badge instead of a number.
pub fn is_unread_dot(x_offset: f64, width: f64, height: f64, title: &str) -> bool {
    x_offset >= 0.0
        && x_offset < 85.0
        && width >= 6.0
        && height >= 6.0
        && title.trim().is_empty()
}

pub fn archive_may_select(unread: i64, has_dot: bool) -> bool {
    unread == 0 && !has_dot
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

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AxObservation {
    pub target: AxTarget,
    pub header: String,
    pub at_bottom: bool,
    pub messages: Vec<ParsedMessage>,
    pub partial: bool,
}

impl AxObservation {
    pub fn keys(&self) -> Vec<Vec<String>> {
        self.messages
            .iter()
            .map(|m| {
                vec![
                    m.direction.clone(),
                    m.sender.clone(),
                    m.msg_type.clone(),
                    m.text.clone(),
                ]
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
        let mut payload = Vec::with_capacity(self.messages.len() + 1);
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
        if self.partial || previous.partial || self.messages.len() <= 1 {
            return false;
        }
        let Some(last) = self.messages.last() else {
            return false;
        };
        if last.direction != "outbound" || last.msg_type != "text" || last.text != text {
            return false;
        }
        let current_keys = self.keys();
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
        return observe(ui, target);
    }
    if current_only || !can_leave(ui, &original) {
        return None;
    }
    let prior = observe(ui, &original)?;
    if !can_leave(ui, &original) || !ui.select(target) {
        return None;
    }
    let prior_texts: Vec<&str> = prior.messages.iter().map(|m| m.text.as_str()).collect();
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
        let next_texts: Vec<&str> = next.messages.iter().map(|m| m.text.as_str()).collect();
        if next_texts == prior_texts {
            last = None;
            continue;
        }
        if let Some(prev_sample) = &last {
            if prev_sample.keys() == next.keys() && prev_sample.partial == next.partial {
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

pub fn guarded_send(
    ui: &mut dyn AxControls,
    target: &AxTarget,
    expected_tail: &str,
    text: &str,
    dry_run: bool,
) -> AxSendResult {
    let denied = AxSendResult {
        state: "not_attempted",
        code: "AX_RECHECK_FAILED",
    };
    let unknown = AxSendResult {
        state: "unknown",
        code: "SEND_OUTCOME_UNKNOWN",
    };
    if expected_tail.is_empty() || text.trim().is_empty() {
        return denied;
    }
    if dry_run {
        return AxSendResult {
            state: "dry_run",
            code: "AX_READ_ONLY",
        };
    }
    if !ui.may_act() {
        return denied;
    }
    let Some(previous) = guarded_read(ui, target, false, false) else {
        return denied;
    };
    if previous.tail_token() != expected_tail
        || !ui.has_button()
        || !ui.may_act()
    {
        return denied;
    }
    let Some(ready) = observe(ui, target) else {
        return denied;
    };
    if ready.tail_token() != expected_tail
        || ui.composer().as_deref() != Some("")
        || !ui.may_act()
        || !ui.write(text)
    {
        return denied;
    }
    // Never clear or restore a draft: the user may have taken over.
    if !ui.may_act() || !ui.has_button() {
        return AxSendResult {
            state: "not_attempted",
            code: "AX_CHECK_DRAFT",
        };
    }
    let Some(current) = observe(ui, target) else {
        return AxSendResult {
            state: "not_attempted",
            code: "AX_CHECK_DRAFT",
        };
    };
    if current.tail_token() != expected_tail
        || ui.composer().as_deref() != Some(text)
        || !ui.may_act()
    {
        return AxSendResult {
            state: "not_attempted",
            code: "AX_CHECK_DRAFT",
        };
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
        if current.keys() != value.keys() {
            return unknown;
        }
    }
    unknown
}

#[cfg(test)]
mod tests {
    use super::*;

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
        }
    }

    fn msg_old() -> ParsedMessage {
        ParsedMessage {
            direction: "outbound".into(),
            sender: "Me".into(),
            text: "收到".into(),
            msg_type: "text".into(),
            time_text: String::new(),
        }
    }

    fn baseline_token() -> String {
        AxObservation {
            target: target_first(),
            header: "甲".into(),
            at_bottom: true,
            messages: vec![msg_old(), msg_inbound()],
            partial: false,
        }
        .tail_token()
    }

    struct Fixture {
        current: Option<AxTarget>,
        active: bool,
        draft: Option<String>,
        wrong_header: bool,
        at_bottom: bool,
        can_send: bool,
        rows: Vec<ParsedMessage>,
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
                can_send: true,
                rows: vec![msg_old(), msg_inbound()],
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
            guarded_send(self, &target_first(), &baseline_token(), "收到", dry)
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
            let second_rows = vec![ParsedMessage {
                direction: "inbound".into(),
                sender: "乙".into(),
                text: "另一条".into(),
                msg_type: "text".into(),
                time_text: String::new(),
            }];
            let messages = if actual == target_first() {
                if self.stale_reads_remaining > 0 {
                    self.stale_reads_remaining -= 1;
                    second_rows
                } else {
                    self.rows.clone()
                }
            } else {
                second_rows
            };
            Some(AxObservation {
                header: if self.wrong_header {
                    "甲@公司".into()
                } else {
                    actual.name.clone()
                },
                target: actual,
                at_bottom: self.at_bottom,
                messages,
                partial: false,
            })
        }

        fn write(&mut self, text: &str) -> bool {
            self.log.push("write".into());
            self.draft = Some(text.to_string());
            if let Some(mut cb) = self.after_write.take() {
                cb(self);
                self.after_write = Some(cb);
            }
            true
        }

        fn press(&mut self) -> bool {
            self.log.push("press".into());
            self.draft = Some(String::new());
            if let Some(mut cb) = self.after_press.take() {
                cb(self);
                self.after_press = Some(cb);
            }
            true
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

        assert!(archive_may_select(0, false));
        assert!(!archive_may_select(1, false));
        assert!(!archive_may_select(0, true));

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
        assert!(!tail.cut_before_unreadable(false));
        assert!(tail.cut_before_unreadable(true));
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
        };
        assert!(obs.valid(&target_first()));
        assert_eq!(obs.messages.len(), 1);
        assert!(obs.tail_token().is_empty());

        let t1 = baseline_token();
        let t2 = baseline_token();
        assert_eq!(t1.len(), 64);
        assert_eq!(t1, t2);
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
                }),
            }
            let res = f.send(false);
            assert_eq!(res.state, "not_attempted", "reason={reason}");
            assert!(f.log.is_empty(), "reason={reason}");
        }

        // Post-write drift returns AX_CHECK_DRAFT and never clears user draft
        for reason in ["input", "changed", "moved", "new", "unknown"] {
            let mut f = Fixture::new();
            let r = reason.to_string();
            f.after_write = Some(Box::new(move |fx| match r.as_str() {
                "input" => fx.active = false,
                "changed" => fx.draft = Some("人改过".into()),
                "moved" => fx.current = Some(target_second()),
                "new" => fx.rows.push(msg_inbound()),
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
