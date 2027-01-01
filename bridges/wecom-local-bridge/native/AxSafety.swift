import CoreGraphics
import CryptoKit
import Foundation

// A row clipped at the top/bottom can be missing its unread badge.
// Use the actual scroll viewport, not the potentially much taller table.
func sidebarRowVisible(_ frame: CGRect, in clip: CGRect) -> Bool {
    !clip.isNull && !clip.isInfinite && !clip.isEmpty &&
        frame.width > 0 && frame.height >= 48 &&
        frame.minY >= clip.minY - 1 && frame.maxY <= clip.maxY + 1 &&
        clip.contains(CGPoint(x: frame.midX, y: frame.midY))
}

func statusReadsWindow(_ arguments: [String]) -> Bool {
    !arguments.contains("--prompt") && !arguments.contains("--permission-only")
}

func isMinimizedWatch(_ arguments: [String], minimized: Bool) -> Bool {
    minimized && arguments.first == "chats" && arguments.contains("--watch")
}

// Only interpret options in option positions. A name or an entire subtitle
// may itself be a literal flag such as "--verified-return".
private func verifiedOptions(_ arguments: [String]) -> [Int] {
    var result: [Int] = []
    var i = 2
    while i < arguments.count {
        result.append(i)
        i += ["--subtitle", "--context-id", "--deadline-ms", "--expected-tail", "--limit"].contains(arguments[i]) ? 2 : 1
    }
    return result
}

func verifiedOptionIndex(_ arguments: [String], _ option: String) -> Int? {
    guard arguments.first == "read-verified" || arguments.first == "send-verified" else {
        return arguments.firstIndex(of: option)
    }
    return verifiedOptions(arguments).first { arguments[$0] == option }
}

func recentWindowRequested(_ arguments: [String]) -> Bool {
    (arguments.first == "read-verified" || arguments.first == "send-verified") &&
        verifiedOptionIndex(arguments, "--recent-window") != nil
}

func validSendArguments(_ arguments: [String]) -> Bool {
    guard arguments.first == "send-verified", arguments.count >= 2, !arguments[1].isEmpty else { return false }
    let required = ["--subtitle", "--context-id", "--expected-tail", "--deadline-ms"]
    let positions = verifiedOptions(arguments)
    let names = positions.map { arguments[$0] }
    guard Set(names).count == names.count, Set(required).isSubset(of: names) else { return false }
    for i in positions {
        let name = arguments[i]
        switch name {
        case "--recent-window", "--current-only", "--dry-run", "--verified-return": continue
        case "--subtitle":
            guard i + 1 < arguments.count else { return false }
        case "--context-id", "--expected-tail":
            guard i + 1 < arguments.count, !arguments[i + 1].isEmpty,
                  !arguments[i + 1].hasPrefix("--") else { return false }
        case "--deadline-ms":
            guard i + 1 < arguments.count, Double(arguments[i + 1])?.isFinite == true else { return false }
        case "--limit":
            guard i + 1 < arguments.count, let limit = Int(arguments[i + 1]), (1...20).contains(limit)
            else { return false }
        default: return false
        }
    }
    guard names.contains("--verified-return") else { return true }
    let dispatch = ["--recent-window", "--verified-return"]
    return names == required + dispatch || names == required + ["--current-only"] + dispatch
}

struct SidebarEvidence {
    let textRows: Int
    let layeredRows: Int
    let selectedRows: Int
    let rightPane: Bool
}

// Navigation rails may be taller than the conversation list. Require
// text and at least two independent signals. A tied match is unsafe.
func sidebarIndex(_ candidates: [SidebarEvidence]) -> Int? {
    var best = 0
    var result: Int?
    for (index, c) in candidates.enumerated() {
        let rank = [c.layeredRows > 0, c.selectedRows == 1, c.rightPane].filter { $0 }.count
        guard c.textRows > 0, rank >= 2, rank >= best else { continue }
        result = rank == best ? nil : index
        best = rank
    }
    return result
}

// Inspect only an independently positioned title line, never a preview,
// full-row accessibility label or combined title/body control.
func watchHeaderFrame(_ box: CGRect, row: CGRect) -> Bool {
    !box.isEmpty && row.contains(box) && box.maxY <= row.midY + 1
}

struct WatchRow {
    let name: String
    let subtitle: String
    let selected: Bool
    let unreadCount: Int
    let hasUnreadDot: Bool
}

func minimizedWatchSnapshot(probe: String, rows: [WatchRow]?) -> [String: Any] {
    let items: [[String: Any]] = (rows ?? []).map {
        ["name": $0.name, "subtitle": $0.subtitle, "selected": $0.selected,
         "unread_count": $0.unreadCount, "has_unread_dot": $0.hasUnreadDot]
    }
    return ["ok": true, "window_minimized": true, "observe_only": true,
            "probe_context_id": probe, "chat_list_found": rows != nil, "chats": items]
}

// These hints are never an authorization. guardedRead still checks the
// original message table, draft, user activity and successful restoration.
enum WatchComposer { case missing, unknown, draft, empty }

// A tail below the viewport can be partially visible or entirely offscreen.
// Missing geometry is inconclusive. Leave the strict read to verify the tail.
func watchTailBelowViewport(_ tail: CGRect?, in clip: CGRect) -> Bool {
    func usable(_ box: CGRect) -> Bool {
        !box.isNull && !box.isInfinite && box.size.width > 0 && box.size.height > 0 &&
            box.minX.isFinite && box.minY.isFinite && box.maxX.isFinite && box.maxY.isFinite
    }
    guard let tail, usable(tail), usable(clip), tail.minX < clip.maxX, tail.maxX > clip.minX else {
        return false
    }
    return tail.maxY > clip.maxY + 2
}

func watchAnchorState(_ rows: [(String, Bool)], header: String, composer: WatchComposer, hasMessages: Bool,
                      tailBelowViewport: () -> Bool) -> String {
    let selected = rows.filter { $0.1 }
    guard let name = selected.first?.0 else { return "no_selection" }
    guard selected.count == 1, rows.filter({ $0.0.lowercased() == name.lowercased() }).count == 1
    else { return "ambiguous" }
    if composer == .missing { return "no_composer" }
    guard headerMatchesTarget(header, name) else { return "unverified" }
    if composer == .draft { return "draft" }
    guard hasMessages else { return "no_messages" }
    guard composer == .empty else { return "unverified" }
    return tailBelowViewport() ? "not_at_bottom" : "ready"
}

// Report only a known obstacle to the normal button path. Absence of this
// hint never confirms sendability or authorizes an alternate action.
func watchButtonUnavailable(anchor: String, composer: WatchComposer, strictBounds: CGRect?,
                            hasButton: (CGRect) -> Bool) -> Bool {
    guard composer == .empty, anchor == "ready" || anchor == "not_at_bottom" else { return false }
    guard let bounds = strictBounds else { return true }
    return !hasButton(bounds)
}

func isTimeLikeText(_ s: String) -> Bool {
    let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty || trimmed.count > 24 { return false }
    let patterns = [
        #"^\d{1,2}:\d{2}$"#,
        #"^(昨天|前天|星期[一二三四五六日天]|周[一二三四五六日天]|Yesterday|Mon|Tue|Wed|Thu|Fri|Sat|Sun)(\s+\d{1,2}:\d{2})?$"#,
        #"^\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?(\s+\d{1,2}:\d{2})?$"#,
        #"^\d{1,2}[-/月]\d{1,2}日?(\s+\d{1,2}:\d{2})?$"#,
    ]
    for p in patterns {
        if trimmed.range(of: p, options: .regularExpression) != nil {
            return true
        }
    }
    return false
}
struct ParsedMessage: Equatable {
    let direction: String
    let sender: String
    let text: String
    let msgType: String
    let timeText: String
    // Internal only. A known inline marker does not identify image content.
    var inlineMarker: String? = nil
}

func inlineAttachmentMarker(_ raw: String, textArea: Bool) -> String? {
    guard textArea else { return nil }
    let label = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    switch label {
    case "\u{fffc}", "[图片]", "[表情]", "[表情/图片]", "[Image]", "[Sticker]": return label
    default: return nil
    }
}

// Only a continuous, readable suffix can be compared to the next window.
// An opaque row never becomes a guessed attachment, direction or timestamp.
struct MessageTail {
    var rows: [ParsedMessage] = []
    var time = ""
    private(set) var partial = false

    mutating func cutBeforeUnreadable(allowed: Bool, rowsAfter: Int) -> Bool {
        // Always discard the prefix and its timestamp, even on failure.
        // An opaque last row never permits recovery.
        rows.removeAll(keepingCapacity: true)
        time = ""
        partial = true
        return allowed && rowsAfter > 0
    }

    func window(limit: Int) -> (rows: [ParsedMessage], partial: Bool)? {
        guard !rows.isEmpty && limit > 0 else { return nil }
        return (Array(rows.suffix(limit)), partial)
    }
}

// A silent conversation may have a small, unlabelled badge instead of a number.
func isUnreadDot(xOffset: CGFloat, size: CGSize, title: String) -> Bool {
    xOffset >= 0 && xOffset < 85 && (6...24).contains(size.width) && (6...24).contains(size.height) &&
        title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
}

func archiveMaySelect(unread: Int, hasDot: Bool, uncertain: Bool = false) -> Bool {
    unread == 0 && !hasDot && !uncertain
}

func parseUnreadBadge(_ s: String) -> Int? {
    let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
    if let n = Int(trimmed), n > 0 && n <= 9999 {
        return n
    }
    if trimmed.hasSuffix("+"), let n = Int(trimmed.dropLast()), n > 0 {
        return n
    }
    if let r = trimmed.range(of: #"(\d+)\s*条未读"#, options: .regularExpression) {
        let digits = trimmed[r].filter { $0.isNumber }
        if let n = Int(digits), n > 0 { return n }
    }
    return nil
}

struct SidebarPart {
    enum Kind { case text, icon, untitledButton }
    let kind: Kind
    let text: String
    let frame: CGRect

    init(_ kind: Kind, _ text: String, _ frame: CGRect) {
        self.kind = kind
        self.text = text
        self.frame = frame
    }
}

struct SidebarRowContent {
    var name = ""
    var subtitle = ""
    var preview = ""
    var timeText = ""
    var unreadCount = 0
    var hasUnreadDot = false
    var archiveUnreadUncertain = false
}

// For the ordinary list only. Text on the second line is a preview even
// when its entire content is a number. An icon can carry its own count.
func parseSidebarRow(_ parts: [SidebarPart], row: CGRect, title: String, description: String) -> SidebarRowContent {
    var result = SidebarRowContent()
    var labels: [SidebarPart] = []
    for part in parts {
        let box = part.frame
        let inside = box.size.width > 0 && box.size.height > 0 && row.contains(box)
        if inside && part.kind == .text && box.minY >= row.midY - 1 {
            // Even when no upper label is available, a lower line can only
            // supply the preview. Require an independent name below.
            if result.preview.isEmpty { result.preview = part.text }
            continue
        }
        if let count = parseUnreadBadge(part.text) {
            if box.width < 46 {
                if inside && (part.kind != .text || watchHeaderFrame(box, row: row)) {
                    result.unreadCount = max(result.unreadCount, count)
                } else {
                    result.archiveUnreadUncertain = true
                }
                continue
            }
        }
        if part.kind == .untitledButton {
            let offset = box.minX - row.minX
            if !inside {
                result.archiveUnreadUncertain = true
            } else if isUnreadDot(xOffset: offset, size: box.size, title: "") {
                result.hasUnreadDot = true
            } else if offset >= 0 && offset < 85 && box.width >= 6 && box.height >= 6 {
                // Preserve the old archive veto for an ambiguous large button.
                result.archiveUnreadUncertain = true
            }
        } else if part.kind == .text {
            labels.append(part)
        }
    }
    labels.sort { a, b in
        if abs(a.frame.minY - b.frame.minY) > 8 { return a.frame.minY < b.frame.minY }
        return a.frame.minX < b.frame.minX
    }
    var nameY: CGFloat?
    for label in labels {
        let text = label.text
        if isTimeLikeText(text) && label.frame.maxX > row.minX + row.width * 0.55 {
            if result.timeText.isEmpty { result.timeText = text }
        } else if result.name.isEmpty {
            result.name = text
            nameY = label.frame.minY
        } else if let y = nameY, abs(label.frame.minY - y) <= 8 && result.subtitle.isEmpty && text.count <= 24 {
            result.subtitle = text
        } else if result.preview.isEmpty {
            result.preview = text
        }
    }

    // A combined description supplies a fallback label, never an unread
    // count. Block automatic archive selection if the old signal might
    // represent a real badge rather than an independently positioned preview.
    let fields = description.split(separator: ",", maxSplits: 1, omittingEmptySubsequences: false)
        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
    if parseUnreadBadge(description) != nil &&
        !(fields.count == 2 && fields[0] == result.name && fields[1] == result.preview) {
        result.archiveUnreadUncertain = true
    }
    if result.name.isEmpty {
        func usableName(_ name: String) -> Bool {
            !name.isEmpty && name != result.preview && !name.allSatisfy { $0.isNumber }
                && parseUnreadBadge(name) == nil
        }
        if usableName(title) { result.name = title }
        else if let name = fields.first, usableName(name) { result.name = name }
        if result.preview.isEmpty && fields.count == 2 && fields[0] == result.name {
            result.preview = fields[1]
        }
    }
    return result
}

func isMainWeComTitle(_ title: String) -> Bool {
    let t = title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return t == "企业微信" || t == "wecom" || t == "wework"
}

// Some WeCom installs have an additional, windowless process. Only a
// successful empty enumeration proves that the second process is inert.
func readableWeComIndex(_ lists: [[String]?], writing: Bool) -> Int? {
    guard !writing || lists.count == 1 else { return nil }
    var match: Int?
    for (index, entry) in lists.enumerated() {
        guard let titles = entry else { return nil }
        if titles.isEmpty { continue }
        guard match == nil, uniqueMainWindowIndex(titles) != nil else { return nil }
        match = index
    }
    return match
}

// Multiple possible main windows are an ambiguous account context.
func uniqueMainWindowIndex(_ titles: [String]) -> Int? {
    let matches = titles.indices.filter { isMainWeComTitle(titles[$0]) }
    return matches.count == 1 ? matches.first : nil
}

func headerMatchesTarget(_ header: String, _ targetName: String) -> Bool {
    !targetName.isEmpty && header.trimmingCharacters(in: .whitespacesAndNewlines) == targetName
}

// Unsupported geometry is never evidence for a sender. In particular, "12:30"
// can be a perfectly ordinary reply if it sits in a side-aligned bubble.
func classifyBubble(_ frame: CGRect, in pane: CGRect, text: String) -> String {
    guard frame.width >= 4, frame.height >= 4, pane.intersects(frame),
        frame.minX >= pane.minX - 1, frame.maxX <= pane.maxX + 1
    else { return "unknown" }
    let dx = frame.midX - pane.midX
    if abs(dx) <= 16 && isTimeLikeText(text) { return "divider" }
    if dx < -24 { return "inbound" }
    if dx > 24 { return "outbound" }
    return "unknown"
}

// The top of the first row can be clipped. Never include an offscreen
// clock as a sender or message just because the other half is visible.
func inlineTimeLabel(_ frame: CGRect, in pane: CGRect, text: String, isStatic: Bool, bodyTop: CGFloat) -> Bool {
    isStatic && frame.width > 0 && frame.height > 0 && frame.height <= 32 &&
        abs(frame.midX - pane.midX) <= 16 && frame.maxY <= bodyTop &&
        isTimeLikeText(text)
}

func standaloneImageAllowed(readOnly: Bool, images: Int, children: Int, labels: Int) -> Bool {
    readOnly && images == 1 && (labels == 0 || labels == 1) && children == labels + 1
}

// Images and stickers are not distinguishable without their contents.
// Reject tiny status icons, detached images and central UI decorations.
func imageBubbleSide(_ frame: CGRect, row: CGRect, pane: CGRect) -> String? {
    guard frame.width >= 48, frame.height >= 48,
          frame.width <= pane.width * 0.70, row.contains(frame),
          pane.contains(CGPoint(x: frame.midX, y: frame.midY)),
          frame.minY - row.minY <= 52, row.maxY - frame.maxY <= 40 else { return nil }
    let side = classifyBubble(frame, in: pane, text: "")
    if side == "inbound" && frame.minX - pane.minX <= 48 { return side }
    if side == "outbound" && pane.maxX - frame.maxX <= 48 { return side }
    return nil
}

func readableComposer(enabled: Bool?, textArea: Bool, writable: Bool, readable: Bool, forRead: Bool) -> Bool {
    if let enabled { return enabled }
    return forRead && textArea && writable && readable
}

func isSendControlLabel(_ label: String) -> Bool {
    label == "发送" || label.lowercased() == "send" || label.hasPrefix("发送(")
}

// Diagnostic vocabulary only. A shortcut or a localized menu entry is
// never a substitute for the verified button and its enabled AXPress.
func isSendHint(_ label: String) -> Bool {
    isSendControlLabel(label) || label == "发送消息" || label.lowercased() == "send message"
}

func sendShortcutKind(character: String, virtualKey: Int?, modifiers: Int?) -> String {
    guard !character.isEmpty || virtualKey != nil else { return "unknown" }
    guard ["\r", "\n", "\u{03}"].contains(character) || virtualKey == 0x24 || virtualKey == 0x4c
    else { return "other" }
    // AXMenuItemModifiers has an inverted command bit.
    switch modifiers {
    case 0: return "command_return"
    case 8: return "return"
    case 12: return "control_return"
    case nil: return "return_modifiers_unknown"
    default: return "modified_return"
    }
}

func localDigest(_ components: [[String]]) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: components) else { return "" }
    return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

struct AxTarget: Equatable {
    let context: String
    let name: String
    let subtitle: String
}

enum PassiveReadError: String, Error {
    case invalid = "AX_PASSIVE_INVALID_REQUEST"
    case restored = "AX_PASSIVE_NOT_MINIMIZED"
    case context = "AX_CONTEXT_CHANGED"
    case sidebar = "AX_PASSIVE_SIDEBAR_UNAVAILABLE"
    case selection = "AX_PASSIVE_SELECTION_UNVERIFIED"
    case incomplete = "AX_PASSIVE_OBSERVATION_INCOMPLETE"
    case unstable = "AX_PASSIVE_UNSTABLE"
}

// The bridge checks its existing binding first. A window epoch alone is
// not a binding and this command cannot create or refresh one.
struct PassiveReadRequest {
    let target: AxTarget
    let limit: Int

    init?(_ arguments: [String]) {
        func validLabel(_ label: String) -> Bool {
            label.count <= 512 && label == label.trimmingCharacters(in: .whitespacesAndNewlines)
                && !label.hasPrefix("--") && label.rangeOfCharacter(from: .controlCharacters) == nil
        }
        guard arguments.count == 8, arguments[0] == "read-passive",
              !arguments[1].isEmpty, validLabel(arguments[1]),
              arguments[2] == "--subtitle", validLabel(arguments[3]),
              arguments[4] == "--probe-context", arguments[5].utf8.count == 64,
              arguments[5].utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }),
              arguments[6] == "--limit", let limit = Int(arguments[7]), (1...20).contains(limit)
        else { return nil }
        target = AxTarget(context: arguments[5], name: arguments[1], subtitle: arguments[3])
        self.limit = limit
    }

    func matches(rows: [WatchRow], header: String) -> Bool {
        let selected = rows.filter { $0.selected }
        guard selected.count == 1, let row = selected.first,
              row.name == target.name, row.subtitle == target.subtitle, header == target.name else { return false }
        return rows.filter { $0.name.lowercased() == target.name.lowercased() }.count == 1
    }

    // No AxControls or write operation is available to this verifier.
    func verify(sample: () throws -> AxObservation, pause: () -> Void) throws -> [String: Any] {
        func checked() throws -> AxObservation {
            let view = try sample()
            guard view.valid(for: target), view.header == target.name, !view.partial,
                  view.messages.count <= limit, view.scope != .legacy,
                  view.scope != .recent || (view.messages.count == 3 && view.strictLastThree)
            else { throw PassiveReadError.incomplete }
            return view
        }
        let first = try checked()
        pause()
        let second = try checked()
        guard first.scope == second.scope, first.messages == second.messages else { throw PassiveReadError.unstable }
        let rows = second.messages.map { item in
            ["direction": item.direction, "sender": item.sender, "text": item.text,
             "msg_type": item.msgType, "time_text": item.timeText]
        }
        return [
            "ok": true, "observe_only": true, "window_minimized": true, "probe_context_id": target.context,
            "verified": true, "at_bottom": true, "chat_name": target.name, "active_header": second.header,
            "subtitle": target.subtitle, "messages": rows, "partial_window": false, "recent_window": second.scope == .recent,
        ]
    }
}

struct AxObservation {
    enum Scope { case legacy, full, recent }
    let target: AxTarget
    let header: String
    let atBottom: Bool
    var messages: [ParsedMessage]
    var partial = false
    var scope: Scope = .legacy

    fileprivate var strictLastThree: Bool {
        atBottom && messages.count >= 3 && messages.suffix(3).enumerated().allSatisfy { index, item in
            let typedMarker = index == 0 && item.msgType == "image" && item.inlineMarker != nil
            return (item.direction == "inbound" || item.direction == "outbound") &&
                (item.msgType == "text" || typedMarker) && !item.sender.isEmpty &&
                !item.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
    }

    // The parser has already discarded everything before the last opaque
    // or clipped row. Never construct this window from non-adjacent bubbles.
    func withRecentWindow() -> AxObservation {
        var view = self
        view.scope = .full
        if partial && strictLastThree {
            view.messages = Array(messages.suffix(3))
            view.scope = .recent
            view.partial = false
        }
        return view
    }

    // Once a short proof was issued, a repaint that exposes older rows
    // must not change the width of the pre-write or post-press check.
    func pinned(to required: Scope) -> AxObservation? {
        guard !partial else { return nil }
        if required == scope { return self }
        guard scope == .full, required == .recent, strictLastThree else { return nil }
        var view = self
        view.messages = Array(messages.suffix(3))
        view.scope = .recent
        return view
    }

    func matching(token expected: String) -> AxObservation? {
        guard !expected.isEmpty else { return nil }
        if token == expected { return self }
        guard let short = pinned(to: .recent), short.token == expected else { return nil }
        return short
    }

    var keys: [[String]] {
        messages.map { item in
            var key = [item.direction, item.sender, item.msgType, item.text]
            if scope == .recent, let marker = item.inlineMarker { key.append(marker) }
            return key
        }
    }

    var token: String {
        guard !partial, messages.last?.direction == "inbound", messages.last?.msgType == "text" else { return "" }
        guard scope != .recent || strictLastThree else { return "" }
        let domain = scope == .recent ? [["recent-window-v1", "3"]] : []
        return localDigest(domain + [[target.context, target.name, target.subtitle]] + keys)
    }

    func valid(for expected: AxTarget) -> Bool {
        target == expected && !target.context.isEmpty && headerMatchesTarget(header, target.name) && atBottom
            && !messages.isEmpty
            && messages.allSatisfy {
                ($0.direction == "inbound" || $0.direction == "outbound") && !$0.text.isEmpty
            }
    }

    // Require a non-empty continuous prefix of the new view, followed by
    // exactly one new outgoing bubble. A cleared composer proves nothing.
    func confirms(previous: AxObservation, text: String) -> Bool {
        guard !previous.partial, target == previous.target,
            let current = pinned(to: previous.scope), let last = current.messages.last,
            last.direction == "outbound", last.msgType == "text", last.text == text,
            current.keys != previous.keys, current.messages.count >= (previous.scope == .recent ? 3 : 2)
        else { return false }
        // If all three prior bubbles are now visible, a change to the
        // oldest one cannot be hidden by projecting to the final three.
        if previous.scope == .recent && scope == .full && messages.count > 3 {
            var beforeEcho = self
            beforeEcho.messages.removeLast()
            guard beforeEcho.pinned(to: .recent)?.keys == previous.keys else { return false }
        }
        let overlap = current.keys.dropLast()
        return previous.keys.suffix(overlap.count).elementsEqual(overlap)
    }
}

protocol AxControls {
    func selected() -> AxTarget?
    func mayAct() -> Bool
    func composer() -> String?
    func hasButton() -> Bool
    func select(_ target: AxTarget) -> Bool
    func sample(_ target: AxTarget) -> AxObservation?
    func write(_ text: String) -> Bool
    func press() -> Bool
    func pause()
}

// Failures may carry only a closed vocabulary and structural counts. No
// target, header, draft, token or part of a message belongs in this trace.
final class ReadDiagnostics {
    enum Stage: String {
        case original_selection, original_leave, original_messages, original_recheck
        case select_target, target_messages, restore
    }
    enum Reason: String {
        case selection_unverified, current_only, activity_or_window_changed, no_composer, draft
        case select_refused, archive_unread, header_mismatch, no_message_table, no_visible_rows
        case last_row_clipped, table_rows_unavailable, not_at_bottom, noncontiguous_rows, strict_image, image_layout
        case ambiguous_divider, opaque_row, unknown_direction, invalid_frame, mixed_direction
        case empty_body, empty_tail, invalid_observation, stale_table, unstable_table, restore_unverified, incomplete_anchor
    }
    struct Failure {
        let stage: Stage
        var reason: Reason
        var visibleRows: Int?
        var totalRows: Int?
        var rowsAfterBlocker: Int?
        var imageCount: Int?
        var bottomVerified: Bool?
        var partialAllowed: Bool?
    }
    var failure = Failure(stage: .original_selection, reason: .selection_unverified)
    var restored: Bool?
    func begin(_ stage: Stage, _ reason: Reason) {
        failure = Failure(stage: stage, reason: reason)
    }
    var payload: [String: Any] {
        var result: [String: Any] = ["observation_stage": failure.stage.rawValue,
                                     "observation_reason": failure.reason.rawValue]
        if let n = failure.visibleRows { result["visible_rows"] = n }
        if let n = failure.totalRows { result["table_rows"] = n }
        if let n = failure.rowsAfterBlocker { result["rows_after_blocker"] = n }
        if let n = failure.imageCount { result["image_count"] = n }
        if let ok = failure.bottomVerified { result["bottom_verified"] = ok }
        if let ok = failure.partialAllowed { result["partial_allowed"] = ok }
        if let restored { result["restore_verified"] = restored }
        return result
    }
}

private func observe(_ ui: AxControls, _ target: AxTarget, trace: ReadDiagnostics? = nil) -> AxObservation? {
    guard ui.selected() == target else { trace?.failure.reason = .selection_unverified; return nil }
    trace?.failure.reason = .invalid_observation
    guard let value = ui.sample(target) else { return nil }
    guard value.valid(for: target) else {
        if !value.atBottom { trace?.failure.reason = .not_at_bottom }
        return nil
    }
    guard ui.selected() == target else { trace?.failure.reason = .selection_unverified; return nil }
    return value
}

private func canLeave(_ ui: AxControls, _ target: AxTarget, trace: ReadDiagnostics?) -> Bool {
    guard ui.mayAct() else { trace?.failure.reason = .activity_or_window_changed; return false }
    guard ui.selected() == target else { trace?.failure.reason = .selection_unverified; return false }
    guard let input = ui.composer() else { trace?.failure.reason = .no_composer; return false }
    guard input.isEmpty else { trace?.failure.reason = .draft; return false }
    guard ui.mayAct() else { trace?.failure.reason = .activity_or_window_changed; return false }
    return true
}

private func stableObservation(_ ui: AxControls, _ target: AxTarget, trace: ReadDiagnostics?) -> AxObservation? {
    guard let first = observe(ui, target, trace: trace) else { return nil }
    guard first.scope == .recent else { return first }
    ui.pause()
    guard let sample = observe(ui, target, trace: trace) else { return nil }
    guard let next = sample.pinned(to: .recent), next.keys == first.keys else {
        trace?.failure.reason = .unstable_table
        return nil
    }
    return next
}

func guardedRead(_ ui: AxControls, _ target: AxTarget, currentOnly: Bool, restore: Bool,
                 trace: ReadDiagnostics? = nil) -> AxObservation? {
    trace?.restored = nil
    trace?.begin(.original_selection, .selection_unverified)
    guard let original = ui.selected(), original.context == target.context else { return nil }
    if original == target {
        trace?.begin(.target_messages, .selection_unverified)
        return stableObservation(ui, target, trace: trace)
    }
    trace?.begin(.original_leave, .current_only)
    guard !currentOnly, canLeave(ui, original, trace: trace) else { return nil }
    trace?.begin(.original_messages, .selection_unverified)
    guard let prior = stableObservation(ui, original, trace: trace) else { return nil }
    guard prior.scope == .legacy || !prior.partial else { trace?.failure.reason = .incomplete_anchor; return nil }
    trace?.begin(.original_recheck, .selection_unverified)
    guard canLeave(ui, original, trace: trace) else { return nil }
    trace?.begin(.select_target, .select_refused)
    guard ui.select(target) else { return nil }
    var verified: AxObservation?
    // The header may change before the message table repaints. Demand two
    // equal reads and refuse the previous table, even when re-labelled.
    var last: AxObservation?
    for _ in 0..<8 {
        ui.pause()
        trace?.begin(.target_messages, .activity_or_window_changed)
        guard ui.mayAct() else { return nil }
        guard let next = observe(ui, target, trace: trace) else { last = nil; continue }
        // A resize can reveal or hide the first rows before a new table
        // arrives. A shared suffix alone does not prove a conversation switch.
        let width = min(next.messages.count, prior.messages.count)
        guard !next.messages.suffix(width).elementsEqual(prior.messages.suffix(width), by: { $0.text == $1.text }) else {
            trace?.failure.reason = .stale_table
            last = nil
            continue
        }
        if last?.keys == next.keys && last?.partial == next.partial && last?.scope == next.scope {
            verified = next
            break
        }
        trace?.failure.reason = .unstable_table
        last = next
    }
    guard restore else { return verified }
    // A successful AX selection request is not evidence that the previous
    // conversation is active again. Never retry a refused selection.
    let targetFailure = trace?.failure
    trace?.begin(.restore, .select_refused)
    trace?.restored = false
    guard canLeave(ui, target, trace: trace), ui.select(original) else { return nil }
    for _ in 0..<8 {
        ui.pause()
        trace?.failure.reason = .activity_or_window_changed
        guard ui.mayAct() else { return nil }
        trace?.failure.reason = .restore_unverified
        if ui.selected() == original {
            trace?.restored = true
            if let targetFailure { trace?.failure = targetFailure }
            return verified
        }
    }
    return nil
}

struct AxSendResult: Equatable {
    let state: String
    let code: String

    static let denied = Self(state: "not_attempted", code: "AX_RECHECK_FAILED")
    static let hold = Self(state: "not_attempted", code: "AX_PREWRITE_HOLD")
    static let checkDraft = Self(state: "not_attempted", code: "AX_CHECK_DRAFT")

    fileprivate static func validTail(_ token: String) -> Bool {
        token.utf8.count == 64 && token.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    // A minimized window cannot verify the tail or issue a write context.
    // A hold preserves manual review only. Any later send verifies anew.
    static func minimizedRefusal(_ args: [String], epoch: String?, readText: () -> String?,
                                 current: (String) -> Bool, now: () -> Double) -> Self {
        let changed = Self(state: "not_attempted", code: "AX_CONTEXT_CHANGED")
        guard validSendArguments(args), verifiedOptionIndex(args, "--dry-run") == nil,
              let context = verifiedOptionIndex(args, "--context-id"),
              let expected = verifiedOptionIndex(args, "--expected-tail"),
              let deadline = verifiedOptionIndex(args, "--deadline-ms"),
              let until = Double(args[deadline + 1]) else { return .denied }
        guard let epoch, epoch == args[context + 1] else { return changed }
        guard validTail(args[expected + 1]), !args[1].trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              hold.checkingDeadline(until, now: now()) == .hold,
              let text = readText(), !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else { return .denied }
        guard current(epoch) else { return changed }
        return hold.checkingDeadline(until, now: now())
    }

    // A partial read cannot issue a token. Still reject a known reply or
    // any visible change to the previously confirmed suffix.
    fileprivate static func unmatched(_ view: AxObservation, previous: AxObservation? = nil) -> Self {
        guard view.partial, let last = view.messages.last, last.direction == "inbound", last.msgType == "text"
        else { return .denied }
        if let previous, zip(view.keys.reversed(), previous.keys.reversed()).contains(where: { $0.0 != $0.1 }) {
            return .denied
        }
        return .hold
    }

    // mayAct also rejects an expired lease. Keep its 100 ms safety margin
    // when deciding whether a pre-write refusal may be held for review.
    func checkingDeadline(_ deadline: Double, now: Double) -> Self {
        guard self == .hold else { return self }
        return deadline.isFinite && now.isFinite && now > 0 && now + 100 < deadline ? self : .denied
    }
}

func guardedSend(_ ui: AxControls, _ target: AxTarget, expectedTail: String, text: String, dryRun: Bool,
                 currentOnly: Bool = false)
    -> AxSendResult
{
    let unknown = AxSendResult(state: "unknown", code: "SEND_OUTCOME_UNKNOWN")
    guard AxSendResult.validTail(expectedTail),
          !target.context.isEmpty, !target.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
        return .denied
    }
    if dryRun { return AxSendResult(state: "dry_run", code: "AX_READ_ONLY") }
    guard ui.mayAct(), let observed = guardedRead(ui, target, currentOnly: currentOnly, restore: false)
    else { return .hold }
    guard let previous = observed.matching(token: expectedTail) else { return .unmatched(observed) }
    guard ui.hasButton(), ui.mayAct(), let sample = observe(ui, target) else { return .hold }
    guard let ready = sample.pinned(to: previous.scope), ready.token == expectedTail
    else { return .unmatched(sample, previous: previous) }
    guard ui.composer() == "", ui.mayAct() else { return .hold }
    // Even a failed write may have changed the draft. Do not clear it,
    // attempt another write or report a pre-write hold past this point.
    guard ui.write(text), ui.mayAct(), ui.hasButton(),
          let current = observe(ui, target)?.pinned(to: previous.scope), current.token == expectedTail,
          ui.composer() == text, ui.mayAct()
    else { return .checkDraft }
    guard ui.press() else { return unknown }
    for _ in 0..<12 {
        ui.pause()
        guard ui.mayAct(), let value = observe(ui, target) else { return unknown }
        if value.confirms(previous: current, text: text) {
            return AxSendResult(state: "local_visible", code: "")
        }
        if current.keys != value.pinned(to: current.scope)?.keys { return unknown }
    }
    return unknown
}
