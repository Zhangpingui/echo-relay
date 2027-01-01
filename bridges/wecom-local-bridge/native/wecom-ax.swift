// EchoRelay — Clean-room open-source macOS Enterprise WeChat Accessibility (AXUIElement) helper
// License: MIT
// Zero external dependencies: uses only Apple Cocoa, ApplicationServices and CryptoKit frameworks.
// Never modifies the WeCom app bundle, never decrypts local databases, never moves the cursor.

import Cocoa
import ApplicationServices
import Foundation

// MARK: - JSON Output Helpers

func writeJSON(_ payload: [String: Any], exitCode: Int32 = 0) -> Never {
    let data = try! JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])
    if let text = String(data: data, encoding: .utf8) {
        print(text)
    }
    exit(exitCode)
}

func failJSON(_ code: String, _ message: String, extra: [String: Any] = [:], exitCode: Int32 = 1) -> Never {
    var payload: [String: Any] = [
        "ok": false,
        "error_code": code,
        "error_message": message,
    ]
    for (k, v) in extra {
        payload[k] = v
    }
    writeJSON(payload, exitCode: exitCode)
}

// MARK: - AXUIElement Utilities

func axCopyValue(_ element: AXUIElement, _ attr: String) -> AnyObject? {
    var ref: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(element, attr as CFString, &ref)
    guard err == .success, let value = ref else { return nil }
    return value
}

func axString(_ element: AXUIElement, _ attr: String) -> String {
    guard let val = axCopyValue(element, attr) else { return "" }
    if let s = val as? String { return s }
    if let n = val as? NSNumber { return n.stringValue }
    return ""
}

func axBool(_ element: AXUIElement, _ attr: String) -> Bool? {
    guard let val = axCopyValue(element, attr) else { return nil }
    if let b = val as? Bool { return b }
    if let n = val as? NSNumber { return n.boolValue }
    return nil
}

func axChildren(_ element: AXUIElement) -> [AXUIElement] {
    guard let val = axCopyValue(element, kAXChildrenAttribute as String) else { return [] }
    return val as? [AXUIElement] ?? []
}

func axRows(_ element: AXUIElement) -> [AXUIElement] {
    if let visible = axCopyValue(element, kAXVisibleRowsAttribute as String) as? [AXUIElement] { return visible }
    if let rows = axCopyValue(element, kAXRowsAttribute as String) as? [AXUIElement] { return rows }
    return axChildren(element)
}

func axAttributeCount(_ element: AXUIElement, _ attribute: String) -> Int? {
    var count: CFIndex = 0
    guard AXUIElementGetAttributeValueCount(element, attribute as CFString, &count) == .success,
          count >= 0 else { return nil }
    return count
}

func axFrame(_ element: AXUIElement) -> CGRect? {
    var posRef: CFTypeRef?
    var sizeRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &posRef) == .success,
          AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &sizeRef) == .success,
          let pVal = posRef, let sVal = sizeRef,
          CFGetTypeID(pVal) == AXValueGetTypeID(),
          CFGetTypeID(sVal) == AXValueGetTypeID()
    else {
        return nil
    }
    var pt = CGPoint.zero
    var sz = CGSize.zero
    guard AXValueGetValue(pVal as! AXValue, .cgPoint, &pt),
          AXValueGetValue(sVal as! AXValue, .cgSize, &sz)
    else {
        return nil
    }
    return CGRect(origin: pt, size: sz)
}

func axRole(_ element: AXUIElement) -> String {
    return axString(element, kAXRoleAttribute as String)
}

func axSubrole(_ element: AXUIElement) -> String {
    return axString(element, kAXSubroleAttribute as String)
}

func axIdentifier(_ element: AXUIElement) -> String {
    return axString(element, "AXIdentifier")
}

func axActions(_ element: AXUIElement) -> [String] {
    var ref: CFArray?
    guard AXUIElementCopyActionNames(element, &ref) == .success,
          let arr = ref as? [String]
    else {
        return []
    }
    return arr
}

// MARK: - WeCom App & Window Discovery

let knownWeComBundleIDs: Set<String> = [
    "com.tencent.WeWorkMac",
    "com.tencent.WeComMac",
    "com.tencent.WeWorkMac.en",
]

func weComProcesses() -> [NSRunningApplication] {
    NSWorkspace.shared.runningApplications.filter {
        knownWeComBundleIDs.contains($0.bundleIdentifier ?? "") && !$0.isTerminated
    }
}

func uniqueWeComProcess(_ candidates: [NSRunningApplication], writing: Bool) -> NSRunningApplication? {
    if candidates.count == 1 { return candidates.first }
    guard !writing, !candidates.isEmpty else { return nil }
    let windows = candidates.map { app -> [String]? in
        let el = AXUIElementCreateApplication(app.processIdentifier)
        guard let wins = axCopyValue(el, kAXWindowsAttribute as String) as? [AXUIElement] else { return nil }
        return wins.map { axString($0, kAXTitleAttribute as String) }
    }
    guard let i = readableWeComIndex(windows, writing: writing) else { return nil }
    return candidates[i]
}

func captureOnlyEnabled(_ home: String) -> Bool {
    let path = (home as NSString).appendingPathComponent(".echorelay-wecom/capture-only")
    var info = stat()
    return lstat(path, &info) == 0 || errno != ENOENT
}

struct WindowInfo {
    let element: AXUIElement
    let frame: CGRect
    let title: String
    let minimized: Bool
}

func findMainWeComWindow(appElement: AXUIElement, allowMissingMinimizedFrame: Bool = false) -> WindowInfo? {
    guard let rawWins = axCopyValue(appElement, kAXWindowsAttribute as String) as? [AXUIElement] else {
        return nil
    }
    let titles = rawWins.map { axString($0, kAXTitleAttribute as String) }
    guard let index = uniqueMainWindowIndex(titles),
          let minimized = axBool(rawWins[index], kAXMinimizedAttribute as String) else { return nil }
    let frame = axFrame(rawWins[index]) ?? .zero
    guard (frame.width > 0 && frame.height > 0) || (allowMissingMinimizedFrame && minimized) else { return nil }
    return WindowInfo(element: rawWins[index], frame: frame, title: titles[index], minimized: minimized)
}

// MARK: - Text & Pattern Helpers

struct TextNode {
    let text: String
    let role: String
    let frame: CGRect
    let element: AXUIElement
}

func collectTextNodes(_ root: AXUIElement, maxDepth: Int = 10, depth: Int = 0, out: inout [TextNode],
                      sidebarIcon: ((SidebarPart) -> Void)? = nil) {
    if depth > maxDepth { return }
    let role = axRole(root)
    let frame = axFrame(root) ?? .zero

    if role == (kAXStaticTextRole as String) || role == (kAXTextAreaRole as String) || role == (kAXTextFieldRole as String) {
        let val = axString(root, kAXValueAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
        let title = axString(root, kAXTitleAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
        let desc = axString(root, kAXDescriptionAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
        let text = !val.isEmpty ? val : (!title.isEmpty ? title : desc)
        if !text.isEmpty {
            out.append(TextNode(text: text, role: role, frame: frame, element: root))
        }
    } else if role == (kAXButtonRole as String) || role == (kAXImageRole as String) {
        let title = axString(root, kAXTitleAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
        let desc = axString(root, kAXDescriptionAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
        let text = !title.isEmpty ? title : desc
        if let sidebarIcon {
            // Empty buttons can be nested below a cell or an avatar. Keep
            // their own bounds and do not use their descriptions as labels.
            let untitled = role == (kAXButtonRole as String) && title.isEmpty
            sidebarIcon(SidebarPart(untitled ? .untitledButton : .icon, text, frame))
        } else if !text.isEmpty && (text.count <= 40) {
            out.append(TextNode(text: text, role: role, frame: frame, element: root))
        }
    }

    for child in axChildren(root) {
        collectTextNodes(child, maxDepth: maxDepth, depth: depth + 1, out: &out, sidebarIcon: sidebarIcon)
    }
}

// MARK: - Pane Discovery (Geometry + Role Based)

struct PaneContainer {
    let element: AXUIElement
    let role: String
    let frame: CGRect
    // Discovery only needs geometry. Query row counts on demand, preserving
    // the visible-rows preference and the fallback for older AX providers.
    var rowCount: Int {
        axAttributeCount(element, kAXVisibleRowsAttribute as String)
            ?? axAttributeCount(element, kAXRowsAttribute as String)
            ?? axRows(element).count
    }
}

func collectListContainers(_ root: AXUIElement, maxDepth: Int = 10, depth: Int = 0, out: inout [PaneContainer]) {
    if depth > maxDepth { return }
    let role = axRole(root)
    if role == (kAXTableRole as String) || role == (kAXOutlineRole as String) || role == (kAXListRole as String) {
        if let f = axFrame(root), f.width >= 140 && f.height >= 160 {
            out.append(PaneContainer(element: root, role: role, frame: f))
            // Do not treat embedded message cards as peer conversation panes.
            return
        }
    }
    for child in axChildren(root) {
        collectListContainers(child, maxDepth: maxDepth, depth: depth + 1, out: &out)
    }
}

// Use roles and geometry, never names or message text, to distinguish
// an icon-only navigation rail, conversation rows and the message pane.
func sidebarCandidates(win: WindowInfo, lists: [PaneContainer]) -> [(PaneContainer, SidebarEvidence)] {
    let boundary = win.frame.minX + win.frame.width * 0.45
    return lists.compactMap { list in
        let clip = viewport(list, window: win)
        guard !clip.isEmpty, clip.minX < boundary, clip.width <= win.frame.width * 0.48 else { return nil }
        let right = lists.contains {
            $0.frame.minX >= clip.maxX - 15 && $0.frame.width >= 240 &&
                win.frame.intersects($0.frame) && $0.frame.maxY > clip.minY && $0.frame.minY < clip.maxY
        }
        let rows = axRows(list.element)
        let selected = rows.filter { axBool($0, kAXSelectedAttribute as String) == true }.count
        var textRows = 0
        var layered = 0
        var sampled = 0
        for row in rows {
            if sampled == 8 { break }
            guard let frame = axFrame(row), sidebarRowVisible(frame, in: clip) else { continue }
            sampled += 1
            var positions: [CGFloat] = []
            func labels(_ node: AXUIElement, _ depth: Int) {
                guard depth <= 5 else { return }
                let role = axRole(node)
                if role == (kAXStaticTextRole as String) || role == (kAXTextFieldRole as String) ||
                    role == (kAXTextAreaRole as String) {
                    if let box = axFrame(node), frame.intersects(box) { positions.append(box.minY) }
                    return
                }
                for child in axChildren(node) { labels(child, depth + 1) }
            }
            labels(row, 0)
            if let first = positions.min(), let last = positions.max() {
                textRows += 1
                if last - first > 8 { layered += 1 }
            }
        }
        return (list, SidebarEvidence(textRows: textRows, layeredRows: layered, selectedRows: selected, rightPane: right))
    }
}

func findChatListContainer(win: WindowInfo) -> PaneContainer? {
    guard !win.frame.isEmpty else { return nil }
    var lists: [PaneContainer] = []
    collectListContainers(win.element, out: &lists)
    let candidates = sidebarCandidates(win: win, lists: lists)
    guard let index = sidebarIndex(candidates.map { $0.1 }) else { return nil }
    return candidates[index].0
}

func findMessageListContainer(win: WindowInfo, chatList: PaneContainer?) -> PaneContainer? {
    var lists: [PaneContainer] = []
    collectListContainers(win.element, out: &lists)
    let minRightX = (chatList?.frame.maxX ?? (win.frame.minX + win.frame.width * 0.25)) - 15
    let rightLists = lists.filter { $0.frame.minX >= minRightX && $0.frame.width >= 240 }
    return rightLists.sorted { a, b in
        (a.frame.width * a.frame.height) > (b.frame.width * b.frame.height)
    }.first
}

func visitComposerFields(win: WindowInfo, chatList: PaneContainer?,
                         visit: (AXUIElement, String, CGRect) -> Void) {
    func walk(_ el: AXUIElement, depth: Int) {
        if depth > 12 { return }
        let role = axRole(el)
        if role == (kAXTableRole as String) || role == (kAXListRole as String) || role == (kAXOutlineRole as String) { return }
        if role == (kAXTextAreaRole as String) || role == (kAXTextFieldRole as String) {
            if let f = axFrame(el), f.width >= 180 && f.height >= 24 {
                let minX = (chatList?.frame.maxX ?? (win.frame.minX + win.frame.width * 0.25)) - 20
                let minY = win.frame.minY + win.frame.height * 0.48
                guard f.minX >= minX && f.minY >= minY else { return }
                visit(el, role, f)
            }
        }
        for c in axChildren(el) {
            walk(c, depth: depth + 1)
        }
    }
    walk(win.element, depth: 0)
}

private func uniqueComposer(win: WindowInfo, chatList: PaneContainer?, forRead: Bool,
                            metadataOnly: Bool) -> (field: AXUIElement, strictBounds: CGRect?)? {
    var found: [(field: AXUIElement, strictBounds: CGRect?)] = []
    visitComposerFields(win: win, chatList: chatList) { el, role, bounds in
        let enabled = axBool(el, kAXEnabledAttribute as String)
        var settable: DarwinBoolean = false
        let check = enabled == nil && forRead
        let writable = check && AXUIElementIsAttributeSettable(el, kAXValueAttribute as CFString, &settable) == .success && settable.boolValue
        let readable = check && (metadataOnly
            ? axCopyValue(el, kAXNumberOfCharactersAttribute as String) is NSNumber
            : axCopyValue(el, kAXValueAttribute as String) is String)
        let textArea = role == (kAXTextAreaRole as String)
        if readableComposer(enabled: enabled, textArea: textArea,
                            writable: writable, readable: readable, forRead: forRead) {
            // Every strict candidate also qualifies for the metadata pass.
            // Retain its bounds without walking the window a second time.
            let strict = readableComposer(enabled: enabled, textArea: textArea,
                                          writable: writable, readable: readable, forRead: false)
            found.append((el, strict ? bounds : nil))
        }
    }
    return found.count == 1 ? found.first : nil
}

func findComposerTextArea(win: WindowInfo, chatList: PaneContainer?, forRead: Bool = false,
                          metadataOnly: Bool = false) -> AXUIElement? {
    uniqueComposer(win: win, chatList: chatList, forRead: forRead, metadataOnly: metadataOnly)?.field
}

func visitComposerButtons(win: WindowInfo, bounds: CGRect, visit: (AXUIElement, CGRect, Bool) -> Void) {
    func walk(_ element: AXUIElement, depth: Int) {
        if depth > 12 { return }
        let role = axRole(element)
        if role == (kAXTableRole as String) || role == (kAXListRole as String) || role == (kAXOutlineRole as String) { return }
        if role == (kAXButtonRole as String), let frame = axFrame(element),
           frame.minY >= bounds.minY - 20, frame.minX >= bounds.minX,
           frame.width > 0, frame.height > 0, win.frame.intersects(frame) {
            let title = axString(element, kAXTitleAttribute as String)
            let label = title.isEmpty ? axString(element, kAXDescriptionAttribute as String) : title
            visit(element, frame, isSendControlLabel(label))
        }
        for child in axChildren(element) { walk(child, depth: depth + 1) }
    }
    walk(win.element, depth: 0)
}

// A button may be disabled until text is present. Its enabled state is
// checked by press() after the independently guarded write.
private func uniqueSendButton(win: WindowInfo, bounds: CGRect) -> AXUIElement? {
    var candidates: [AXUIElement] = []
    visitComposerButtons(win: win, bounds: bounds) { element, _, matches in
        if matches && axActions(element).contains(kAXPressAction as String) { candidates.append(element) }
    }
    return candidates.count == 1 ? candidates.first : nil
}

func findActiveChatHeader(win: WindowInfo, chatList: PaneContainer?, staticOnly: Bool = false) -> String {
    let minX = (chatList?.frame.maxX ?? (win.frame.minX + win.frame.width * 0.25)) - 10
    let maxY = win.frame.minY + 88
    var headerTexts: [TextNode] = []

    // Walk window header containers ONLY — strictly skip AXScrollArea / AXTable / AXOutline / AXList
    // so offscreen/scrolled-up message rows inside message_list never pollute the active chat header.
    func walkHeader(_ el: AXUIElement, depth: Int) {
        if depth > 7 { return }
        let role = axRole(el)
        if staticOnly && (role == (kAXTextFieldRole as String) || role == (kAXTextAreaRole as String)) { return }
        if role == (kAXScrollAreaRole as String)
            || role == (kAXTableRole as String)
            || role == (kAXOutlineRole as String)
            || role == (kAXListRole as String)
        {
            return
        }
        if role == (kAXStaticTextRole as String) || role == (kAXTextFieldRole as String) {
            if let f = axFrame(el),
               f.minX >= minX,
               f.minY >= win.frame.minY,
               f.maxY <= maxY,
               f.width >= 16
            {
                let val = axString(el, kAXValueAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
                let title = axString(el, kAXTitleAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
                let text = !val.isEmpty ? val : title
                if !text.isEmpty && !isTimeLikeText(text) {
                    headerTexts.append(TextNode(text: text, role: role, frame: f, element: el))
                }
            }
        }
        for child in axChildren(el) {
            walkHeader(child, depth: depth + 1)
        }
    }

    walkHeader(win.element, depth: 0)
    headerTexts.sort { a, b in
        if abs(a.frame.minY - b.frame.minY) > 8 { return a.frame.minY < b.frame.minY }
        return a.frame.minX < b.frame.minX
    }
    return headerTexts.first?.text ?? ""
}

// MARK: - Chat Row Parsing

struct ChatRowInfo {
    let element: AXUIElement
    let name: String
    let subtitle: String
    let preview: String
    let timeText: String
    let unreadCount: Int
    let hasUnreadDot: Bool
    let archiveUnreadUncertain: Bool
    let selected: Bool
    let frame: CGRect
}

// A minimized provider may expose only a combined row description. Never
// request it or fall back to preview, message, composer or header controls.
func watchSidebarRows(_ list: PaneContainer, window: WindowInfo, limit: Int) -> [WatchRow] {
    let visible = axCopyValue(list.element, kAXVisibleRowsAttribute as String) as? [AXUIElement]
    let clip = viewport(list, window: window, requireScroll: visible == nil)
    guard !clip.isEmpty else { return [] }
    var result: [WatchRow] = []
    for row in visible ?? axRows(list.element) {
        if result.count >= limit { break }
        guard let frame = axFrame(row), sidebarRowVisible(frame, in: clip) else { continue }
        var labels: [(CGRect, String)] = []
        var unread = 0
        var dot = false
        func walk(_ node: AXUIElement, _ depth: Int) {
            guard depth <= 8 else { return }
            let role = axRole(node)
            if role == (kAXStaticTextRole as String) || role == (kAXButtonRole as String) ||
                role == (kAXImageRole as String) {
                guard let box = axFrame(node), watchHeaderFrame(box, row: frame) else { return }
                let isText = role == (kAXStaticTextRole as String)
                guard isText || box.width < 46 else { return }
                let value = isText ? axString(node, kAXValueAttribute as String) : ""
                let raw = value.isEmpty ? axString(node, kAXTitleAttribute as String) : value
                guard raw.rangeOfCharacter(from: .newlines) == nil else { return }
                let text = raw.trimmingCharacters(in: .whitespaces)
                if box.width < 46, let count = parseUnreadBadge(text) {
                    unread = max(unread, count)
                } else if role == (kAXButtonRole as String),
                          isUnreadDot(xOffset: box.minX - frame.minX, size: box.size, title: text) {
                    dot = true
                } else if isText && !text.isEmpty && !isTimeLikeText(text) {
                    labels.append((box, text))
                }
                return
            }
            for child in axChildren(node) { walk(child, depth + 1) }
        }
        for child in axChildren(row) { walk(child, 0) }
        labels.sort { $0.0.minX < $1.0.minX }
        guard let (box, name) = labels.first else { continue }
        let subtitle = labels.dropFirst().first { abs($0.0.minY - box.minY) <= 8 && $0.1.count <= 24 }?.1 ?? ""
        result.append(WatchRow(name: name, subtitle: subtitle,
            selected: axBool(row, kAXSelectedAttribute as String) == true, unreadCount: unread, hasUnreadDot: dot))
    }
    return result
}

func watchComposer(win: WindowInfo, list: PaneContainer) -> (state: WatchComposer, strictBounds: CGRect?) {
    guard let match = uniqueComposer(win: win, chatList: list, forRead: true, metadataOnly: true)
    else { return (.missing, nil) }
    guard let count = axCopyValue(match.field, kAXNumberOfCharactersAttribute as String) as? NSNumber,
          CFGetTypeID(count) == CFNumberGetTypeID(), count.doubleValue.isFinite, count.doubleValue >= 0
    else { return (.unknown, nil) }
    return count.doubleValue == 0 ? (.empty, match.strictBounds) : (.draft, nil)
}

func parseChatRows(chatList: PaneContainer, window: WindowInfo, limit: Int) -> [ChatRowInfo] {
    let visible = axCopyValue(chatList.element, kAXVisibleRowsAttribute as String) as? [AXUIElement]
    let clip = viewport(chatList, window: window, requireScroll: visible == nil)
    guard !clip.isNull && !clip.isEmpty else { return [] }
    let rawRows = visible ?? axRows(chatList.element)
    var result: [ChatRowInfo] = []

    for row in rawRows {
        if result.count >= limit { break }
        let rowFrame = axFrame(row) ?? .zero
        guard sidebarRowVisible(rowFrame, in: clip) else { continue }

        var nodes: [TextNode] = []
        var parts: [SidebarPart] = []
        collectTextNodes(row, maxDepth: 8, out: &nodes, sidebarIcon: { parts.append($0) })
        parts.append(contentsOf: nodes.map { SidebarPart(.text, $0.text, $0.frame) })
        let fields = parseSidebarRow(parts, row: rowFrame,
            title: axString(row, kAXTitleAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines),
            description: axString(row, kAXDescriptionAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines))
        let selected = axBool(row, kAXSelectedAttribute as String) ?? false
        if !fields.name.isEmpty {
            result.append(ChatRowInfo(
                element: row,
                name: fields.name,
                subtitle: fields.subtitle,
                preview: fields.preview,
                timeText: fields.timeText,
                unreadCount: fields.unreadCount,
                hasUnreadDot: fields.hasUnreadDot,
                archiveUnreadUncertain: fields.archiveUnreadUncertain,
                selected: selected,
                frame: rowFrame
            ))
        }
    }
    return result
}

// MARK: - Message List Parsing

func normalizeInlineAttachments(_ raw: String) -> (text: String, onlyAttachment: Bool) {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return ("", false) }
    let stripped = trimmed.replacingOccurrences(of: "\u{FFFC}", with: "").trimmingCharacters(in: .whitespacesAndNewlines)
    if stripped.isEmpty {
        return ("[图片]", true)
    }
    let clean = trimmed.replacingOccurrences(of: "\u{FFFC}", with: "[表情/图片]")
    return (clean, false)
}

func inferMediaType(_ text: String, onlyAttachment: Bool = false) -> String {
    if onlyAttachment { return "image" }
    let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if t == "[图片]" || t == "[表情]" || t == "[表情/图片]" || t == "[Image]" || t == "[Sticker]" { return "image" }
    if t == "[语音]" || t == "[Voice]" { return "voice" }
    if t == "[文件]" || t == "[视频]" || t == "[File]" || t == "[Video]" { return "file" }
    if t.hasPrefix("[链接]") || t.hasPrefix("[卡片]") || t.hasPrefix("[小程序]") { return "card" }
    return "text"
}

// MARK: - Visible message rows and guarded controls

func viewport(_ list: PaneContainer, window: WindowInfo, requireScroll: Bool = false) -> CGRect {
    var clip = list.frame.intersection(window.frame)
    var node = list.element
    for _ in 0..<4 {
        guard let parent = axCopyValue(node, kAXParentAttribute as String),
              CFGetTypeID(parent) == AXUIElementGetTypeID() else { break }
        node = parent as! AXUIElement
        if axRole(node) == (kAXScrollAreaRole as String), let frame = axFrame(node) {
            clip = clip.intersection(frame)
            return clip
        }
    }
    return requireScroll ? .null : clip
}

// A negative hint for a restored window. Only request the table's final
// element, never its descendants, text, or the entire AXRows array.
func watchTailObstructed(_ list: PaneContainer, window: WindowInfo) -> Bool {
    let attribute = kAXRowsAttribute as String
    guard !window.minimized, let count = axAttributeCount(list.element, attribute), count > 0 else { return false }
    var slice: CFArray?
    guard AXUIElementCopyAttributeValues(list.element, attribute as CFString, count - 1, 1, &slice) == .success,
          let rows = slice as? [AXUIElement], rows.count == 1,
          watchTailBelowViewport(axFrame(rows[0]), in: viewport(list, window: window)) else { return false }
    // A resize or an arriving message can invalidate the one-row sample.
    return axAttributeCount(list.element, attribute) == count && axFrame(list.element) == list.frame
}

func messageViewport(messageList: PaneContainer, window: WindowInfo, trace: ReadDiagnostics?, requireSuffix: Bool = false)
    -> (CGRect, [AXUIElement])? {
    let clip = viewport(messageList, window: window)
    let visible = axRows(messageList.element).filter { row in
        guard let frame = axFrame(row), frame.width > 0, frame.height > 0 else { return false }
        return clip.intersects(frame)
    }
    // Require the actual last row of the AX table to be on-screen and fully
    // revealed at the lower edge. AXVisibleRows alone cannot establish this.
    trace?.failure.visibleRows = visible.count
    trace?.failure.bottomVerified = false
    guard let last = visible.last, let lastFrame = axFrame(last) else {
        trace?.failure.reason = .no_visible_rows
        return nil
    }
    guard lastFrame.maxY <= clip.maxY + 2 else {
        trace?.failure.reason = .last_row_clipped
        return nil
    }
    guard let all = axCopyValue(messageList.element, kAXRowsAttribute as String) as? [AXUIElement],
          let end = all.last else {
        trace?.failure.reason = .table_rows_unavailable
        return nil
    }
    trace?.failure.totalRows = all.count
    guard CFEqual(last, end) else { trace?.failure.reason = .not_at_bottom; return nil }
    if requireSuffix {
        guard all.count >= visible.count,
              zip(all.suffix(visible.count), visible).allSatisfy({ CFEqual($0.0, $0.1) }) else {
            trace?.failure.reason = .noncontiguous_rows
            return nil
        }
    }
    trace?.failure.bottomVerified = true
    return (clip, visible)
}

func parseMessages(messageList: PaneContainer, window: WindowInfo, chatName: String, limit: Int,
                   allowPartial: Bool, recentWindow: Bool, trace: ReadDiagnostics?) -> (rows: [ParsedMessage], partial: Bool)? {
    trace?.failure.partialAllowed = allowPartial || recentWindow
    guard let (clip, visible) = messageViewport(messageList: messageList, window: window, trace: trace,
                                              requireSuffix: recentWindow)
    else { return nil }
    var tail = MessageTail()
    let windowRows = visible.suffix(limit + 10)
    func acceptRow(_ row: AXUIElement, rowsAfter: Int) -> Bool {
        var nodes: [TextNode] = []
        collectTextNodes(row, maxDepth: 9, out: &nodes)
        var parts = nodes.filter { node in
            [kAXStaticTextRole as String, kAXTextAreaRole as String, kAXTextFieldRole as String].contains(node.role)
        }.sorted { a,b in
            if a.frame.minY != b.frame.minY { return a.frame.minY < b.frame.minY }
            return a.frame.minX < b.frame.minX
        }
        if recentWindow {
            guard let box = axFrame(row), clip.contains(box),
                  parts.allSatisfy({ box.contains($0.frame) && clip.contains($0.frame) }) else {
                trace?.failure.reason = .invalid_frame
                return false
            }
        }
        let clockOnly = parts.count == 1 && parts[0].role == (kAXStaticTextRole as String) &&
            classifyBubble(parts[0].frame, in: clip, text: parts[0].text) == "divider"
        if parts.isEmpty || clockOnly {
            // Only look at role and geometry. A single AXImage may be
            // preceded by a clock in the same AXCell. No pixel access.
            let cells = axChildren(row)
            if cells.count == 1, axRole(cells[0]) == (kAXCellRole as String) {
                let children = axChildren(cells[0])
                let images = children.filter { axRole($0) == (kAXImageRole as String) }
                if !images.isEmpty {
                    trace?.failure.imageCount = images.count
                    trace?.failure.reason = allowPartial ? .image_layout : .strict_image
                    guard standaloneImageAllowed(readOnly: allowPartial, images: images.count,
                                                 children: children.count, labels: parts.count),
                          let rect = axFrame(images[0]), let rowFrame = axFrame(row),
                          let side = imageBubbleSide(rect, row: rowFrame, pane: clip) else { return false }
                    if let label = parts.first {
                        guard children.contains(where: { CFEqual($0, label.element) }),
                              inlineTimeLabel(label.frame, in: clip, text: label.text,
                                              isStatic: label.role == (kAXStaticTextRole as String),
                                              bodyTop: rect.minY) else { return false }
                        tail.time = label.text
                    }
                    tail.rows.append(ParsedMessage(direction: side,
                        sender: side == "inbound" ? chatName : "Me",
                        text: "[图片]", msgType: "image", timeText: tail.time))
                    return true
                }
                if clockOnly && (children.count != 1 || !CFEqual(children[0], parts[0].element)) {
                    trace?.failure.reason = .ambiguous_divider
                    return false
                }
            } else if clockOnly && (cells.count != 1 || !CFEqual(cells[0], parts[0].element)) {
                trace?.failure.reason = .ambiguous_divider
                return false
            }
        }
        if parts.count > 1, let label = parts.first,
           inlineTimeLabel(label.frame, in: clip, text: label.text,
                           isStatic: label.role == (kAXStaticTextRole as String), bodyTop: parts[1].frame.minY) {
            tail.time = label.text
            parts.removeFirst()
        }
        guard let primary = parts.max(by: { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }) else {
            let description = axString(row, kAXDescriptionAttribute as String)
            if isTimeLikeText(description) { tail.time = description; return true }
            // A WeCom row can contain only an unlabelled control. Never
            // merge the text from its two sides into one continuous window.
            guard nodes.isEmpty, description.isEmpty,
                  tail.cutBeforeUnreadable(allowed: allowPartial, rowsAfter: rowsAfter) else {
                trace?.failure.reason = .opaque_row
                return false
            }
            return true
        }
        let direction = classifyBubble(primary.frame, in: clip, text: primary.text)
        if parts.count == 1 && direction == "divider" {
            tail.time = primary.text
            return true
        }
        guard direction == "inbound" || direction == "outbound" else {
            trace?.failure.reason = .unknown_direction
            return false
        }
        var sender = direction == "outbound" ? "Me" : chatName
        var body: [String] = []
        for part in parts {
            guard part.frame.width > 0 && part.frame.height > 0 else { trace?.failure.reason = .invalid_frame; return false }
            if direction == "inbound" && parts.count > 1 && body.isEmpty &&
                part.frame.height <= 22 && part.frame.minY < primary.frame.minY - 6 {
                sender = part.text
                continue
            }
            let side = classifyBubble(part.frame, in: clip, text: part.text)
            guard side == direction else { trace?.failure.reason = .mixed_direction; return false }
            body.append(part.text)
        }
        let normalized = normalizeInlineAttachments(body.joined(separator: "\n"))
        guard !normalized.text.isEmpty else { trace?.failure.reason = .empty_body; return false }
        let marker = recentWindow && parts.count == 1
            ? inlineAttachmentMarker(primary.text, textArea: primary.role == (kAXTextAreaRole as String)) : nil
        tail.rows.append(ParsedMessage(direction: direction, sender: sender, text: normalized.text,
            msgType: inferMediaType(normalized.text, onlyAttachment: normalized.onlyAttachment), timeText: tail.time,
            inlineMarker: marker))
        return true
    }
    for (index, row) in windowRows.enumerated() {
        let rowsAfter = windowRows.count - index - 1
        trace?.failure.rowsAfterBlocker = rowsAfter
        trace?.failure.imageCount = nil
        if !acceptRow(row, rowsAfter: rowsAfter) {
            guard tail.cutBeforeUnreadable(allowed: recentWindow, rowsAfter: rowsAfter) else { return nil }
        }
    }
    trace?.failure.rowsAfterBlocker = nil
    trace?.failure.imageCount = nil
    guard let result = tail.window(limit: limit) else { trace?.failure.reason = .empty_tail; return nil }
    trace?.failure.reason = .invalid_observation
    return result
}

func probeContextID(_ app: NSRunningApplication, _ window: WindowInfo) -> String? {
    guard !app.isTerminated, let start = app.launchDate, let bundle = app.bundleIdentifier,
          knownWeComBundleIDs.contains(bundle), isMainWeComTitle(window.title) else { return nil }
    let epoch = localDigest([[bundle, String(app.processIdentifier),
                              String(start.timeIntervalSince1970), axIdentifier(window.element)]])
    return epoch.isEmpty ? nil : epoch
}

func contextID(_ app: NSRunningApplication, _ window: WindowInfo) -> String? {
    guard !window.minimized else { return nil }
    return probeContextID(app, window)
}

func boundWindow(_ app: NSRunningApplication, _ window: WindowInfo, _ epoch: String,
                 writing: Bool) -> WindowInfo? {
    guard let live = uniqueWeComProcess(weComProcesses(), writing: writing),
          live.processIdentifier == app.processIdentifier,
          let current = findMainWeComWindow(appElement: AXUIElementCreateApplication(live.processIdentifier),
                                            allowMissingMinimizedFrame: true),
          CFEqual(current.element, window.element), probeContextID(live, current) == epoch else { return nil }
    return current
}

// Window discovery and AX traversal are not atomic. A restore, replacement
// window or process switch must discard the entire in-flight sample.
func watchWindowUnchanged(_ app: NSRunningApplication, _ window: WindowInfo, _ epoch: String,
                          writing: Bool = false) -> Bool {
    guard let current = boundWindow(app, window, epoch, writing: writing) else { return false }
    return current.minimized == window.minimized && current.frame == window.frame
}

// A minimized, already selected chat has a separate read-only path. It has
// no access to a composer, focus operations, activation, selection or send.
func readPassive(_ request: PassiveReadRequest, app: NSRunningApplication, win: WindowInfo) throws -> [String: Any] {
    guard win.minimized else { throw PassiveReadError.restored }
    let target = request.target
    guard probeContextID(app, win) == target.context else { throw PassiveReadError.context }
    func confirmCurrent() throws -> PaneContainer {
        guard watchWindowUnchanged(app, win, target.context) else { throw PassiveReadError.context }
        guard let list = findChatListContainer(win: win) else { throw PassiveReadError.sidebar }
        let clip = viewport(list, window: win)
        let visible = axRows(list.element).filter { row in
            guard let frame = axFrame(row) else { return false }
            return sidebarRowVisible(frame, in: clip)
        }
        let rows = watchSidebarRows(list, window: win, limit: 200)
        // A row without a separate title could hide a same-named contact.
        guard !rows.isEmpty, rows.count == visible.count,
              visible.allSatisfy({ axBool($0, kAXSelectedAttribute as String) != nil })
        else { throw PassiveReadError.sidebar }
        let header = findActiveChatHeader(win: win, chatList: list, staticOnly: true)
        guard request.matches(rows: rows, header: header) else { throw PassiveReadError.selection }
        guard watchWindowUnchanged(app, win, target.context) else { throw PassiveReadError.context }
        return list
    }
    return try request.verify(sample: {
        let list = try confirmCurrent()
        guard let pane = findMessageListContainer(win: win, chatList: list),
              let result = parseMessages(messageList: pane, window: win, chatName: target.name,
                                         limit: request.limit, allowPartial: false, recentWindow: true, trace: nil)
        else { throw PassiveReadError.incomplete }
        let again = try confirmCurrent()
        guard CFEqual(again.element, list.element) else { throw PassiveReadError.unstable }
        return AxObservation(target: target, header: target.name, atBottom: true,
                             messages: result.rows, partial: result.partial).withRecentWindow()
    }, pause: { usleep(75_000) })
}

func parentConnected() -> Bool {
    var input = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0)
    // The bridge keeps this pipe open. EOF, another command or a closed
    // parent must stop the operation before either UI mutation.
    return poll(&input, 1, 0) == 0 && getppid() != 1
}

final class LiveControls: AxControls {
    var trace: ReadDiagnostics?
    let app: NSRunningApplication
    let window: WindowInfo
    let list: PaneContainer
    let context: String
    let limit: Int
    let deadline: Double?
    let archive: Bool
    let recentWindow: Bool
    let allowPartial: Bool
    let started = ProcessInfo.processInfo.systemUptime

    init(_ app: NSRunningApplication, _ window: WindowInfo, _ list: PaneContainer, _ context: String, _ limit: Int, _ deadline: Double?, archive: Bool, recentWindow: Bool) {
        self.app = app
        self.window = window
        self.list = list
        self.context = context
        self.limit = limit
        self.deadline = deadline
        self.archive = archive
        self.recentWindow = recentWindow
        allowPartial = deadline == nil && captureOnlyEnabled(ProcessInfo.processInfo.environment["HOME"] ?? NSHomeDirectory())
    }

    func pause() { usleep(75_000) }

    private func validWindow() -> Bool {
        uniqueWeComProcess(weComProcesses(), writing: deadline != nil)?.processIdentifier == app.processIdentifier &&
        contextID(app, window) == context &&
        axBool(window.element, kAXMinimizedAttribute as String) == false &&
        axFrame(window.element) == window.frame &&
        isMainWeComTitle(axString(window.element, kAXTitleAttribute as String))
    }

    func mayAct() -> Bool {
        if let deadline, (captureOnlyEnabled(ProcessInfo.processInfo.environment["HOME"] ?? NSHomeDirectory())
            || !parentConnected() || Date().timeIntervalSince1970 * 1000 + 100 >= deadline) { return false }
        guard validWindow(),
              let session = CGSessionCopyCurrentDictionary() as? [String: Any],
              session[kCGSessionOnConsoleKey as String] as? Bool == true,
              session[kCGSessionLoginDoneKey as String] as? Bool == true,
              session["CGSSessionScreenIsLocked"] as? Bool != true else { return false }
        let elapsed = ProcessInfo.processInfo.systemUptime - started
        let margin = app.isActive ? 1.5 : 0
        let events: [CGEventType] = [.keyDown, .leftMouseDown, .leftMouseDragged, .rightMouseDown, .scrollWheel, .flagsChanged]
        return events.allSatisfy {
            CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: $0) > elapsed + margin
        }
    }

    private func rows() -> [ChatRowInfo] { parseChatRows(chatList: list, window: window, limit: 200) }

    func selected() -> AxTarget? {
        guard validWindow() else { return nil }
        let all = rows()
        let selected = all.filter { $0.selected }
        guard selected.count == 1, let item = selected.first,
              all.filter({ $0.name.lowercased() == item.name.lowercased() }).count == 1,
              headerMatchesTarget(findActiveChatHeader(win: window, chatList: list), item.name) else { return nil }
        return AxTarget(context: context, name: item.name, subtitle: item.subtitle)
    }

    func select(_ target: AxTarget) -> Bool {
        let candidates = rows().filter { $0.name.lowercased() == target.name.lowercased() }
        guard target.context == context, candidates.count == 1, let row = candidates.first,
              row.name == target.name, row.subtitle == target.subtitle, !row.selected else { return false }
        guard !archive || archiveMaySelect(unread: row.unreadCount, hasDot: row.hasUnreadDot,
                                          uncertain: row.archiveUnreadUncertain) else {
            trace?.failure.reason = .archive_unread
            return false
        }
        guard composer() == "", mayAct() else { return false }
        if axActions(row.element).contains(kAXPressAction as String) {
            return mayAct() && AXUIElementPerformAction(row.element, kAXPressAction as CFString) == .success
        }
        return mayAct() && AXUIElementSetAttributeValue(row.element, kAXSelectedAttribute as CFString, kCFBooleanTrue) == .success
    }

    func sample(_ target: AxTarget) -> AxObservation? {
        let header = findActiveChatHeader(win: window, chatList: list)
        guard headerMatchesTarget(header, target.name) else { trace?.failure.reason = .header_mismatch; return nil }
        guard let pane = findMessageListContainer(win: window, chatList: list) else {
            trace?.failure.reason = .no_message_table
            return nil
        }
        guard let messages = parseMessages(messageList: pane, window: window, chatName: target.name,
                                           limit: limit, allowPartial: allowPartial,
                                           recentWindow: recentWindow, trace: trace) else { return nil }
        guard header == findActiveChatHeader(win: window, chatList: list) else {
            trace?.failure.reason = .header_mismatch
            return nil
        }
        let view = AxObservation(target: target, header: header, atBottom: true, messages: messages.rows, partial: messages.partial)
        return recentWindow ? view.withRecentWindow() : view
    }

    // Resolve both controls before each final message check. No slow
    // tree traversal between the check and the write/press.
    private var fieldForAction: AXUIElement?
    private var buttonForAction: AXUIElement?
    private var expectedDraft: String?
    // Opt-in mode on versions with a plain Return preference and no send
    // button. Never select this action as a fallback after a failed press.
    var returnIntent: (target: AxTarget, token: String)?
    private var verifiedReturn: VerifiedReturn?
    private func ownsReturn(_ expected: String) -> Bool {
        guard let intent = returnIntent, mayAct(), selected() == intent.target,
              let value = sample(intent.target), value.valid(for: intent.target),
              value.matching(token: intent.token) != nil else { return false }
        let application = AXUIElementCreateApplication(app.processIdentifier)
        guard selected() == intent.target, let field = fieldForAction,
              let focus = axCopyValue(application, kAXFocusedUIElementAttribute as String),
              CFEqual(focus, field), let current = composer(),
              current.utf8.elementsEqual(expected.utf8) else { return false }
        return mayAct()
    }

    private func input() -> AXUIElement? {
        fieldForAction ?? findComposerTextArea(win: window, chatList: list,
                                               forRead: deadline == nil || returnIntent != nil)
    }

    func composer() -> String? {
        guard let field = input() else { return nil }
        return axCopyValue(field, kAXValueAttribute as String) as? String
    }

    func write(_ text: String) -> Bool {
        guard let field = fieldForAction, axCopyValue(field, kAXValueAttribute as String) as? String == "",
              mayAct() else { return false }
        expectedDraft = text
        if returnIntent != nil {
            return verifiedReturn?.write(text, owner: { self.ownsReturn("") }) == true
        }
        return AXUIElementSetAttributeValue(field, kAXValueAttribute as CFString, text as CFString) == .success
    }

    private func button() -> AXUIElement? {
        guard let field = input(), let bounds = axFrame(field) else { return nil }
        return uniqueSendButton(win: window, bounds: bounds)
    }

    func hasButton() -> Bool {
        if returnIntent != nil {
            guard deadline != nil, !archive, let field = findComposerTextArea(
                win: window, chatList: list, forRead: true, metadataOnly: true) else { return false }
            if let verifiedReturn {
                guard CFEqual(verifiedReturn.composer, field), let text = expectedDraft else { return false }
                return verifiedReturn.ready(text, owner: mayAct)
            }
            guard expectedDraft == nil, let action = VerifiedReturn(
                enabled: true, app: app, window: window.element, composer: field) else { return false }
            verifiedReturn = action
            fieldForAction = field
            return action.ready("", owner: mayAct)
        }
        fieldForAction = findComposerTextArea(win: window, chatList: list)
        buttonForAction = fieldForAction != nil ? button() : nil
        return buttonForAction != nil
    }

    func press() -> Bool {
        if returnIntent != nil {
            guard let text = expectedDraft, composer() == text else { return false }
            return verifiedReturn?.press(text, owner: { self.ownsReturn(text) }) == true
        }
        guard let control = buttonForAction, let text = expectedDraft, composer() == text,
              axBool(control, kAXEnabledAttribute as String) == true, mayAct() else { return false }
        return AXUIElementPerformAction(control, kAXPressAction as CFString) == .success
    }
}

// MARK: - Privacy-Safe AX Tree Inspector

// The side of a rectangle alone does not establish message direction.
// Never ask for the contents of a control in this diagnostic.
func inspectMessageLayout(win: WindowInfo, list: PaneContainer?) -> [String: Any] {
    guard let list, let pane = findMessageListContainer(win: win, chatList: list) else {
        return ["bottom_verified": false, "reason": "no_message_table"]
    }
    let trace = ReadDiagnostics()
    trace.begin(.target_messages, .no_visible_rows)
    guard let (clip, visible) = messageViewport(messageList: pane, window: win, trace: trace) else {
        return trace.payload
    }
    func geometry(_ f: CGRect) -> [Int] {
        [Int(f.minX - clip.minX), Int(f.minY - clip.minY), Int(f.width), Int(f.height)]
    }
    let recent = visible.suffix(6)
    let rows: [[String: Any]] = recent.enumerated().map { index, row in
        var parts: [[String: Any]] = []
        func scan(_ node: AXUIElement, depth: Int) {
            guard depth <= 9 && parts.count < 16 else { return }
            let role = axRole(node)
            if [kAXStaticTextRole, kAXTextFieldRole, kAXTextAreaRole, kAXImageRole, kAXButtonRole]
                .contains(where: { role == $0 as String }) {
                guard let frame = axFrame(node) else { parts.append(["role": role, "geometry": "missing"]); return }
                parts.append(["role": role, "box": geometry(frame),
                              "geometric_side": classifyBubble(frame, in: clip, text: ""),
                              "clipped": !clip.contains(frame)])
            }
            for child in axChildren(node) { scan(child, depth: depth + 1) }
        }
        scan(row, depth: 0)
        let frame = axFrame(row) ?? .zero
        return ["rows_after": recent.count - index - 1, "box": geometry(frame),
                "top_clipped": frame.minY < clip.minY, "bottom_clipped": frame.maxY > clip.maxY + 2,
                "parts": parts]
    }
    return ["bottom_verified": true, "pane_size": [Int(clip.width), Int(clip.height)],
            "visible_rows": visible.count, "rows": rows]
}

// Inspect eligibility without querying the draft value, traversing message
// content, exposing a control label or carrying out a write/press test.
func inspectControls(app: AXUIElement, win: WindowInfo, list: PaneContainer?) -> [String: Any] {
    func relativeFrame(_ box: CGRect) -> [Int] {
        [Int(box.minX - win.frame.minX), Int(box.minY - win.frame.minY), Int(box.width), Int(box.height)]
    }
    func enabledInfo(_ el: AXUIElement) -> (Bool?, Int32) {
        var value: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(el, kAXEnabledAttribute as CFString, &value)
        return ((value as? NSNumber)?.boolValue, status.rawValue)
    }
    // Query only the menu structure already provided by the application.
    // Avoid the Window, Contacts and Recent submenus (user data).
    var menuAvailable = false
    var sendMenus: [[String: Any]] = []
    if let bar = axCopyValue(app, kAXMenuBarAttribute as String),
       CFGetTypeID(bar) == AXUIElementGetTypeID() {
        menuAvailable = true
        let allowed: Set<String> = ["编辑", "会话", "聊天", "消息", "edit", "chat", "conversation", "messages"]
        for group in axChildren(bar as! AXUIElement) where axRole(group) == (kAXMenuBarItemRole as String) {
            guard allowed.contains(axString(group, kAXTitleAttribute as String).lowercased()) else { continue }
            for menu in axChildren(group) where axRole(menu) == (kAXMenuRole as String) {
                for entry in axChildren(menu) where axRole(entry) == (kAXMenuItemRole as String) {
                    guard isSendHint(axString(entry, kAXTitleAttribute as String)) else { continue }
                    let shortcut = sendShortcutKind(
                        character: axString(entry, kAXMenuItemCmdCharAttribute as String),
                        virtualKey: (axCopyValue(entry, kAXMenuItemCmdVirtualKeyAttribute as String) as? NSNumber)?.intValue,
                        modifiers: (axCopyValue(entry, kAXMenuItemCmdModifiersAttribute as String) as? NSNumber)?.intValue)
                    sendMenus.append(["shortcut": shortcut,
                        "enabled": enabledInfo(entry).0.map { $0 as Any } ?? NSNull(),
                        "supports_press": axActions(entry).contains(kAXPressAction as String)])
                }
            }
        }
    }
    var sendButtons: [[String: Any]] = []
    func scanButtons(_ element: AXUIElement, depth: Int) {
        guard depth <= 12 else { return }
        let role = axRole(element)
        if [kAXTableRole, kAXListRole, kAXOutlineRole, kAXTextAreaRole, kAXTextFieldRole].contains(where: { role == $0 as String }) {
            return
        }
        if role == (kAXButtonRole as String) {
            let title = axString(element, kAXTitleAttribute as String)
            let label = title.isEmpty ? axString(element, kAXDescriptionAttribute as String) : title
            guard isSendHint(label) else { return }
            let frame = axFrame(element)
            let hidden = axBool(element, kAXHiddenAttribute as String)
            let visibility: String
            if hidden == true { visibility = "hidden" }
            else if let frame {
                visibility = frame.isEmpty || !win.frame.intersects(frame) ? "outside_window" : "in_window"
            } else { visibility = "unknown" }
            sendButtons.append([
                "visibility": visibility, "strict_label": isSendControlLabel(label),
                "frame": frame.map(relativeFrame) ?? [], "enabled": enabledInfo(element).0.map { $0 as Any } ?? NSNull(),
                "supports_press": axActions(element).contains(kAXPressAction as String),
            ])
            return
        }
        for child in axChildren(element) { scanButtons(child, depth: depth + 1) }
    }
    scanButtons(win.element, depth: 0)
    var fields: [[String: Any]] = []
    var strict = 0
    var watch = 0
    visitComposerFields(win: win, chatList: list) { el, role, bounds in
        let (enabled, status) = enabledInfo(el)
        var settable: DarwinBoolean = false
        let settableStatus = AXUIElementIsAttributeSettable(el, kAXValueAttribute as CFString, &settable)
        let writable = settableStatus == .success && settable.boolValue
        let lengthKnown = axCopyValue(el, kAXNumberOfCharactersAttribute as String) is NSNumber
        let textArea = role == (kAXTextAreaRole as String)
        let watchEligible = readableComposer(enabled: enabled, textArea: textArea, writable: writable,
                                              readable: lengthKnown, forRead: true)
        let strictEligible = readableComposer(enabled: enabled, textArea: textArea, writable: writable,
                                               readable: lengthKnown, forRead: false)
        if strictEligible { strict += 1 }
        if watchEligible { watch += 1 }
        var buttons: [[String: Any]] = []
        var matchingActions = 0
        visitComposerButtons(win: win, bounds: bounds) { element, frame, matches in
            let (buttonEnabled, buttonStatus) = enabledInfo(element)
            let supportsPress = axActions(element).contains(kAXPressAction as String)
            if matches && supportsPress { matchingActions += 1 }
            buttons.append([
                "frame": relativeFrame(frame), "send_label_match": matches,
                "enabled": buttonEnabled.map { $0 as Any } ?? NSNull(),
                "enabled_status": buttonStatus, "supports_press": supportsPress,
            ])
        }
        let actions = axActions(el)
        fields.append([
            "role": role, "frame": relativeFrame(bounds), "enabled": enabled.map { $0 as Any } ?? NSNull(),
            "supports_confirm": actions.contains(kAXConfirmAction as String),
            "supports_press": actions.contains(kAXPressAction as String),
            "enabled_status": status, "value_settable": writable, "value_settable_status": settableStatus.rawValue,
            "character_count_available": lengthKnown, "watch_candidate": watchEligible,
            "strict_candidate": strictEligible, "matching_send_actions": matchingActions, "buttons": buttons,
        ])
    }
    return ["chat_list_found": list != nil, "composer_found": strict == 1, "watch_composer_found": watch == 1,
            "message_layout": inspectMessageLayout(win: win, list: list),
            "fields": fields, "send_buttons": sendButtons,
            "menu_bar_available": menuAvailable, "send_menu_items": sendMenus]
}

func inspectTree(_ element: AXUIElement, depth: Int, maxDepth: Int, showLabels: Bool) -> [String: Any] {
    var node: [String: Any] = [
        "role": axRole(element),
    ]
    let sub = axSubrole(element)
    if !sub.isEmpty { node["subrole"] = sub }
    let ident = axIdentifier(element)
    if !ident.isEmpty { node["id"] = ident }
    if let f = axFrame(element) {
        node["frame"] = [Int(f.minX), Int(f.minY), Int(f.width), Int(f.height)]
    }
    let title = axString(element, kAXTitleAttribute as String)
    let val = axString(element, kAXValueAttribute as String)
    let desc = axString(element, kAXDescriptionAttribute as String)
    if showLabels {
        if !title.isEmpty { node["title"] = String(title.prefix(60)) }
        if !val.isEmpty { node["value"] = String(val.prefix(60)) }
        if !desc.isEmpty { node["desc"] = String(desc.prefix(60)) }
    } else {
        if !title.isEmpty { node["title_len"] = title.count }
        if !val.isEmpty { node["value_len"] = val.count }
        if !desc.isEmpty { node["desc_len"] = desc.count }
    }

    let kids = axChildren(element)
    node["child_count"] = kids.count
    if depth < maxDepth && !kids.isEmpty {
        // Cap per-container sample to keep inspect output compact and fast
        let sample = Array(kids.prefix(12))
        node["children"] = sample.map { inspectTree($0, depth: depth + 1, maxDepth: maxDepth, showLabels: showLabels) }
    }
    return node
}

// MARK: - CLI Argument Parsing & Command Dispatch

let args = Array(CommandLine.arguments.dropFirst())
let cmd = args.first ?? "status"

func flagValue(_ name: String) -> String? {
    if let idx = verifiedOptionIndex(args, name), idx + 1 < args.count {
        return args[idx + 1]
    }
    return nil
}

func hasFlag(_ name: String) -> Bool {
    return verifiedOptionIndex(args, name) != nil
}

func readSendTextFromStdin() -> String? {
    guard let line = readLine(),
          let body = try? JSONDecoder().decode([String: String].self, from: Data(line.utf8)) else { return nil }
    return body["text"]
}

@main
struct WeComAx {
    static func main() {
        let writing = cmd == "send-verified"
        if writing && !validSendArguments(args) {
            failJSON("AX_GUARD_REQUIRED", "发送参数不匹配。", extra: ["delivery_state":"not_attempted"])
        }
        let home = ProcessInfo.processInfo.environment["HOME"] ?? NSHomeDirectory()
        guard acquireAxLease(home) != nil else {
            failJSON("AX_OWNER_BUSY", "本机桥正在执行其他操作。", extra: ["delivery_state":"not_attempted"])
        }
        let axTrusted: Bool = {
            if cmd == "status" && hasFlag("--prompt") {
                let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
                return AXIsProcessTrustedWithOptions(opts)
            }
            return AXIsProcessTrusted()
        }()
        let candidates = weComProcesses()
        if args == ["status", "--permission-only", "--approval-idle"] {
            let idle = axTrusted && candidates.count == 1 && !captureOnlyEnabled(home) &&
                VerifiedReturn.approvalIdle(target: candidates[0].processIdentifier)
            writeJSON(["ok": true, "approval_idle": idle])
        }
        if writing && (captureOnlyEnabled(home) || candidates.count != 1) {
            failJSON("AX_READ_ONLY", "当前只允许读取。", extra: ["delivery_state":"not_attempted"])
        }
        // A permission probe must never enumerate windows, even when
        // multiple processes have the same bundle identifier.
        if cmd == "status" && (!statusReadsWindow(args) || !axTrusted) {
            writeJSON([
                "ok":true, "running":!candidates.isEmpty, "ax_trusted":axTrusted,
                "status_summary": candidates.isEmpty ? "企业微信未运行" :
                    (axTrusted ? "企业微信运行中 · AX权限已授权" : "企业微信运行中 · AX权限未授权")
            ])
        }
        let wecomApp = axTrusted ? uniqueWeComProcess(candidates, writing: writing) : nil
        if !candidates.isEmpty && wecomApp == nil {
            failJSON(axTrusted ? "AX_CONTEXT_AMBIGUOUS" : "AX_NOT_TRUSTED",
                     "无法核实唯一的企微主窗口。", extra: ["running":true,"ax_trusted":axTrusted])
        }

        if cmd == "status" {
            guard let app = wecomApp else {
                writeJSON([
                    "ok": true,
                    "running": false,
                    "ax_trusted": axTrusted,
                    "status_summary": "企业微信未运行",
                ])
            }
            let pid = app.processIdentifier
            var payload: [String: Any] = [
                "ok": true,
                "running": true,
                "pid": pid,
                "is_active": app.isActive,
                "is_hidden": app.isHidden,
                "bundle_id": app.bundleIdentifier ?? "",
                "app_name": app.localizedName ?? "企业微信",
                "ax_trusted": axTrusted,
            ]
            if axTrusted {
                let appEl = AXUIElementCreateApplication(pid)
                if let win = findMainWeComWindow(appElement: appEl) {
                    let chatList = findChatListContainer(win: win)
                    let msgList = findMessageListContainer(win: win, chatList: chatList)
                    let composer = findComposerTextArea(win: win, chatList: chatList)
                    let activeChat = findActiveChatHeader(win: win, chatList: chatList)
                    let rows = chatList.map { parseChatRows(chatList: $0, window: win, limit: 60) } ?? []
                    let totalUnread = rows.reduce(0) { $0 + $1.unreadCount }

                    payload["window_found"] = true
                    payload["window_minimized"] = win.minimized
                    payload["window_frame"] = [Int(win.frame.minX), Int(win.frame.minY), Int(win.frame.width), Int(win.frame.height)]
                    payload["chat_list_found"] = chatList != nil
                    payload["chat_rows_loaded"] = rows.count
                    payload["message_list_found"] = msgList != nil
                    payload["composer_found"] = composer != nil
                    payload["active_chat"] = activeChat
                    payload["unread_total"] = totalUnread
                    payload["status_summary"] = "企业微信运行中 (PID \(pid)) · AX权限: 已授权 · 已识别会话 \(rows.count) 个"
                } else {
                    payload["window_found"] = false
                    payload["status_summary"] = "企业微信运行中 (PID \(pid)) · AX权限: 已授权 · 主窗口未打开"
                }
            } else {
                payload["status_summary"] = "企业微信运行中 (PID \(pid)) · AX权限: 未授权（请在系统设置 → 隐私与安全性 → 辅助功能中勾选终端）"
            }
            writeJSON(payload)
        }

        guard let app = wecomApp else {
            failJSON("WECOM_NOT_RUNNING", "企业微信未运行，请先打开企业微信桌面端")
        }
        guard axTrusted else {
            failJSON("AX_NOT_TRUSTED", "当前进程未获得 macOS 辅助功能权限", extra: [
                "running": true,
                "pid": app.processIdentifier,
                "ax_trusted": false,
            ])
        }

        let appEl = AXUIElementCreateApplication(app.processIdentifier)
        let watch = cmd == "chats" && hasFlag("--watch")
        guard let win = findMainWeComWindow(appElement: appEl, allowMissingMinimizedFrame: watch || writing) else {
            failJSON("WINDOW_NOT_FOUND", "无法确认唯一的企业微信主窗口，请检查窗口状态。")
        }
        // A minimized send is a terminal refusal, even if the window restores
        // while reading stdin. Never enter the interactive path on this request.
        func refuseMinimizedSend(_ win: WindowInfo) -> Never {
            let result = AxSendResult.minimizedRefusal(
                args, epoch: probeContextID(app, win), readText: readSendTextFromStdin,
                current: { epoch in
                    watchWindowUnchanged(app, win, epoch, writing: true) &&
                        AXIsProcessTrusted() && !captureOnlyEnabled(home) && parentConnected()
                }, now: { Date().timeIntervalSince1970 * 1000 })
            writeJSON(["ok":false, "delivery_state":result.state, "error_code":result.code])
        }
        if writing && win.minimized { refuseMinimizedSend(win) }

        switch cmd {
        case "inspect":
            let depth = Int(flagValue("--depth") ?? "6") ?? 6
            let showLabels = hasFlag("--show-labels")
            if hasFlag("--controls-only") {
                guard !win.minimized else { failJSON("AX_CONTEXT_CHANGED", "企微窗口未就绪。") }
                let list = findChatListContainer(win: win)
                var controls = inspectControls(app: appEl, win: win, list: list)
                let field = findComposerTextArea(win: win, chatList: list, forRead: true, metadataOnly: true)
                controls["verified_return"] = VerifiedReturn.diagnostic(app: app, window: win.element,
                    composer: field, owner: { candidates.count == 1 }).rawValue
                controls["input_checks"] = VerifiedReturn.summary(app: app, window: win.element, composer: field)
                writeJSON(["ok": true, "ax_trusted": axTrusted, "capture_only": captureOnlyEnabled(home),
                           "single_process": candidates.count == 1, "detected": controls])
            }
            let chatList = findChatListContainer(win: win)
            let msgList = findMessageListContainer(win: win, chatList: chatList)
            let composer = findComposerTextArea(win: win, chatList: chatList)
            var lists: [PaneContainer] = []
            collectListContainers(win.element, out: &lists)
            let candidates: [[String: Any]] = sidebarCandidates(win: win, lists: lists).map { pane, evidence in
                let frame = pane.frame
                return ["frame": [Int(frame.minX - win.frame.minX), Int(frame.minY - win.frame.minY),
                                  Int(frame.width), Int(frame.height)],
                        "row_count": pane.rowCount, "sample_text_rows": evidence.textRows,
                        "sample_layered_rows": evidence.layeredRows, "selected_rows": evidence.selectedRows,
                        "right_pane": evidence.rightPane]
            }
            let chatListFrame: [Int] = chatList.map { [Int($0.frame.minX), Int($0.frame.minY), Int($0.frame.width), Int($0.frame.height)] } ?? []
            let msgListFrame: [Int] = msgList.map { [Int($0.frame.minX), Int($0.frame.minY), Int($0.frame.width), Int($0.frame.height)] } ?? []
            let composerFrame: [Int] = composer.flatMap { axFrame($0) }.map { [Int($0.minX), Int($0.minY), Int($0.width), Int($0.height)] } ?? []
            let winFrameArr: [Int] = [Int(win.frame.minX), Int(win.frame.minY), Int(win.frame.width), Int(win.frame.height)]
            let detectedInfo: [String: Any] = [
                "chat_list_role": chatList?.role ?? "none",
                "chat_list_frame": chatListFrame,
                "chat_list_rows": chatList?.rowCount ?? 0,
                "message_list_role": msgList?.role ?? "none",
                "message_list_frame": msgListFrame,
                "message_list_rows": msgList?.rowCount ?? 0,
                "composer_found": composer != nil,
                "composer_frame": composerFrame,
                "all_lists_count": lists.count,
                "sidebar_candidates": candidates,
            ]
            let inspectPayload: [String: Any] = [
                "ok": true,
                "pid": app.processIdentifier,
                "bundle_id": app.bundleIdentifier ?? "",
                "window_frame": winFrameArr,
                "detected": detectedInfo,
                "tree": inspectTree(win.element, depth: 0, maxDepth: min(depth, 8), showLabels: showLabels),
            ]
            writeJSON(inspectPayload)

        case "chats":
            let limit = max(1, min(Int(flagValue("--limit") ?? "40") ?? 40, 200))
            if isMinimizedWatch(args, minimized: win.minimized) {
                guard let probe = probeContextID(app, win) else {
                    failJSON("AX_CONTEXT_CHANGED", "企微窗口未就绪。")
                }
                let rows = findChatListContainer(win: win).map { watchSidebarRows($0, window: win, limit: limit) }
                guard watchWindowUnchanged(app, win, probe) else { failJSON("AX_CONTEXT_CHANGED", "企微窗口状态已变化。") }
                writeJSON(minimizedWatchSnapshot(probe: probe, rows: rows))
            }
            guard let context = contextID(app, win) else {
                failJSON("AX_CONTEXT_CHANGED", "企微窗口未就绪。")
            }
            guard let chatList = findChatListContainer(win: win) else {
                failJSON("CHAT_LIST_NOT_FOUND", "未定位到企业微信左侧会话列表，请运行 wecom-ax inspect 协助适配")
            }
            let rows = parseChatRows(chatList: chatList, window: win, limit: limit)
            let items: [[String: Any]] = rows.map { r in
                [
                    "name": r.name,
                    "subtitle": r.subtitle,
                    "preview": r.preview,
                    "time_text": r.timeText,
                    "unread_count": r.unreadCount,
                    "has_unread_dot": r.hasUnreadDot,
                    "selected": r.selected,
                ]
            }
            let header = findActiveChatHeader(win: win, chatList: chatList)
            var payload: [String: Any] = [
                "ok": true,
                "context_id": context,
                "active_chat": header,
                "count": items.count,
                "chats": items,
            ]
            if watch || hasFlag("--check-button") {
                let pane = findMessageListContainer(win: win, chatList: chatList)
                let composer = watchComposer(win: win, list: chatList)
                let anchor = watchAnchorState(rows.map { ($0.name, $0.selected) }, header: header,
                    composer: composer.state, hasMessages: (pane?.rowCount ?? 0) > 0) {
                    guard let pane else { return false }
                    return watchTailObstructed(pane, window: win)
                }
                payload["anchor_state"] = anchor
                // A truncated sidebar may hide a second selection or namesake.
                if (rows.count < limit || chatList.rowCount == rows.count) &&
                    watchButtonUnavailable(anchor: anchor, composer: composer.state, strictBounds: composer.strictBounds,
                                            hasButton: { uniqueSendButton(win: win, bounds: $0) != nil }) {
                    payload["button_unavailable"] = true
                }
                guard watchWindowUnchanged(app, win, context) else { failJSON("AX_CONTEXT_CHANGED", "企微窗口状态已变化。") }
            }
            writeJSON(payload)

        case "read-passive":
            guard let request = PassiveReadRequest(args) else {
                failJSON(PassiveReadError.invalid.rawValue, "被动读取参数不可核对。")
            }
            do { writeJSON(try readPassive(request, app: app, win: win)) }
            catch let error as PassiveReadError {
                failJSON(error.rawValue, "无法核实最小化窗口的当前会话，等待恢复后补读。")
            } catch {
                failJSON(PassiveReadError.incomplete.rawValue, "无法核实当前会话。")
            }

        case "read-verified", "send-verified":
            let sending = cmd == "send-verified"
            let deadline = flagValue("--deadline-ms").flatMap(Double.init)
            guard args.count >= 2, let context = contextID(app, win), context == flagValue("--context-id"),
                  let subtitle = flagValue("--subtitle") else {
                failJSON("AX_CONTEXT_CHANGED", "企微上下文不可核对。", extra: ["delivery_state":"not_attempted"])
            }
            guard let chatList = findChatListContainer(win: win) else {
                if sending, let current = boundWindow(app, win, context, writing: true), current.minimized {
                    refuseMinimizedSend(current)
                }
                failJSON("AX_CONTEXT_CHANGED", "企微上下文不可核对。", extra: ["delivery_state":"not_attempted"])
            }
            let target = AxTarget(context: context, name: args[1], subtitle: subtitle)
            let archive = !sending && hasFlag("--archive")
            let limit = max(1, min(Int(flagValue("--limit") ?? "20") ?? 20, archive ? 200 : 20))
            let recent = recentWindowRequested(args)
            let controls = LiveControls(app, win, chatList, context, limit, sending ? deadline : nil,
                                        archive: archive, recentWindow: recent)
            if sending {
                guard let until = deadline, until.isFinite, let expected = flagValue("--expected-tail"),
                      let text = readSendTextFromStdin() else {
                    failJSON("AX_GUARD_REQUIRED", "发送凭据缺失。", extra: ["delivery_state":"not_attempted"])
                }
                if hasFlag("--verified-return") {
                    guard recent, args.suffix(2).elementsEqual(["--recent-window", "--verified-return"]) else {
                        failJSON("AX_GUARD_REQUIRED", "发送参数不匹配。", extra: ["delivery_state":"not_attempted"])
                    }
                    controls.returnIntent = (target, expected)
                }
                let result = guardedSend(controls, target, expectedTail: expected, text: text,
                                         dryRun: hasFlag("--dry-run"), currentOnly: hasFlag("--current-only"))
                    .checkingDeadline(until, now: Date().timeIntervalSince1970 * 1000)
                if result.state == "local_visible" {
                    writeJSON(["ok":true, "delivery_state":result.state, "external_sent_id":"ax_local_" + UUID().uuidString])
                }
                writeJSON(["ok":false, "delivery_state":result.state, "error_code":result.code])
            }
            let trace = ReadDiagnostics()
            controls.trace = trace
            guard let read = guardedRead(controls, target, currentOnly: hasFlag("--current-only"),
                                         restore: hasFlag("--restore"), trace: trace) else {
                failJSON("AX_OBSERVATION_INCOMPLETE", "用户正在操作或缺少连续的会话证据。", extra: trace.payload)
            }
            let messages = read.messages.map { m in
                ["direction":m.direction, "sender":m.sender, "text":m.text, "msg_type":m.msgType, "time_text":m.timeText]
            }
            var response: [String: Any] = [
                "ok":true, "verified":true, "at_bottom":read.atBottom, "context_id":context,
                "chat_name":target.name, "subtitle":target.subtitle, "active_header":read.header,
                "messages":messages, "count":messages.count, "tail_token":read.token, "partial_window":read.partial,
            ]
            if recent {
                response["recent_window"] = read.scope == .recent
                // A complete repaint may expose a longer history. Only the
                // same strict suffix accepted by matching(token:) can
                // corroborate an already-issued short proof.
                if read.scope == .full, let short = read.pinned(to: .recent), !short.token.isEmpty {
                    response["recent_tail_token"] = short.token
                }
            }
            writeJSON(response)

        default:
            failJSON("AX_GUARD_REQUIRED", "请使用与当前版本匹配的企微桥。旧版读写指令已停用。")
        }
    }
}
