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
struct ParsedMessage {
    let direction: String
    let sender: String
    let text: String
    let msgType: String
    let timeText: String
}

// Only a continuous, readable suffix can be compared to the next window.
// An opaque row never becomes a guessed attachment, direction or timestamp.
struct MessageTail {
    var rows: [ParsedMessage] = []
    var time = ""
    private(set) var partial = false

    mutating func cutBeforeUnreadable(allowPartial: Bool) -> Bool {
        guard allowPartial else { return false }
        rows.removeAll(keepingCapacity: true)
        time = ""
        partial = true
        return true
    }

    func window(limit: Int) -> (rows: [ParsedMessage], partial: Bool)? {
        guard !rows.isEmpty && limit > 0 else { return nil }
        return (Array(rows.suffix(limit)), partial)
    }
}

// A silent conversation may have a small, unlabelled badge instead of a number.
func isUnreadDot(xOffset: CGFloat, size: CGSize, title: String) -> Bool {
    xOffset >= 0 && xOffset < 85 && size.width >= 6 && size.height >= 6 &&
        title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
}

func archiveMaySelect(unread: Int, hasDot: Bool) -> Bool {
    unread == 0 && !hasDot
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

func localDigest(_ components: [[String]]) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: components) else { return "" }
    return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

struct AxTarget: Equatable {
    let context: String
    let name: String
    let subtitle: String
}

struct AxObservation {
    let target: AxTarget
    let header: String
    let atBottom: Bool
    let messages: [ParsedMessage]
    var partial = false

    var keys: [[String]] {
        messages.map { [$0.direction, $0.sender, $0.msgType, $0.text] }
    }

    var token: String {
        guard !partial, messages.last?.direction == "inbound", messages.last?.msgType == "text" else { return "" }
        return localDigest([[target.context, target.name, target.subtitle]] + keys)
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
        guard !partial, !previous.partial, let last = messages.last, last.direction == "outbound", last.msgType == "text",
            last.text == text, keys != previous.keys, messages.count > 1
        else { return false }
        let overlap = keys.dropLast()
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

private func observe(_ ui: AxControls, _ target: AxTarget) -> AxObservation? {
    guard ui.selected() == target, let value = ui.sample(target), value.valid(for: target),
        ui.selected() == target
    else { return nil }
    return value
}

private func canLeave(_ ui: AxControls, _ target: AxTarget) -> Bool {
    ui.mayAct() && ui.selected() == target && ui.composer() == "" && ui.mayAct()
}

func guardedRead(_ ui: AxControls, _ target: AxTarget, currentOnly: Bool, restore: Bool) -> AxObservation? {
    guard let original = ui.selected(), original.context == target.context else { return nil }
    if original == target { return observe(ui, target) }
    guard !currentOnly, canLeave(ui, original), let prior = observe(ui, original),
        canLeave(ui, original), ui.select(target)
    else { return nil }
    var verified: AxObservation?
    // The header may change before the message table repaints. Demand two
    // equal reads and refuse the previous table, even when re-labelled.
    var last: AxObservation?
    for _ in 0..<8 {
        ui.pause()
        guard ui.mayAct() else { return nil }
        guard let next = observe(ui, target),
            next.keys.map({ $0[3] }) != prior.keys.map({ $0[3] })
        else {
            last = nil
            continue
        }
        if last?.keys == next.keys && last?.partial == next.partial {
            verified = next
            break
        }
        last = next
    }
    guard restore else { return verified }
    // A successful AX selection request is not evidence that the previous
    // conversation is active again. Never retry a refused selection.
    guard canLeave(ui, target), ui.select(original) else { return nil }
    for _ in 0..<8 {
        ui.pause()
        guard ui.mayAct() else { return nil }
        if ui.selected() == original { return verified }
    }
    return nil
}

struct AxSendResult {
    let state: String
    let code: String
}

func guardedSend(_ ui: AxControls, _ target: AxTarget, expectedTail: String, text: String, dryRun: Bool)
    -> AxSendResult
{
    let denied = AxSendResult(state: "not_attempted", code: "AX_RECHECK_FAILED")
    let unknown = AxSendResult(state: "unknown", code: "SEND_OUTCOME_UNKNOWN")
    guard !expectedTail.isEmpty, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
        return denied
    }
    if dryRun { return AxSendResult(state: "dry_run", code: "AX_READ_ONLY") }
    guard ui.mayAct(),
        let previous = guardedRead(ui, target, currentOnly: false, restore: false),
        previous.token == expectedTail, ui.hasButton(), ui.mayAct(),
        let ready = observe(ui, target), ready.token == expectedTail,
        ui.composer() == "", ui.mayAct(), ui.write(text)
    else { return denied }
    // Never clear or restore a draft: the user may have taken over.
    guard ui.mayAct(), ui.hasButton(), let current = observe(ui, target), current.token == expectedTail,
        ui.composer() == text,
        ui.mayAct()
    else { return AxSendResult(state: "not_attempted", code: "AX_CHECK_DRAFT") }
    guard ui.press() else { return unknown }
    for _ in 0..<12 {
        ui.pause()
        guard ui.mayAct(), let value = observe(ui, target) else { return unknown }
        if value.confirms(previous: current, text: text) {
            return AxSendResult(state: "local_visible", code: "")
        }
        if current.keys != value.keys { return unknown }
    }
    return unknown
}
