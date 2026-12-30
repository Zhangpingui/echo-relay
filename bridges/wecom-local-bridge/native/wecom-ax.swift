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

func findMainWeComWindow(appElement: AXUIElement) -> WindowInfo? {
    guard let rawWins = axCopyValue(appElement, kAXWindowsAttribute as String) as? [AXUIElement] else {
        return nil
    }
    let titles = rawWins.map { axString($0, kAXTitleAttribute as String) }
    guard let index = uniqueMainWindowIndex(titles),
          let frame = axFrame(rawWins[index]), frame.width > 0, frame.height > 0,
          let minimized = axBool(rawWins[index], kAXMinimizedAttribute as String) else { return nil }
    return WindowInfo(element: rawWins[index], frame: frame, title: titles[index], minimized: minimized)
}

// MARK: - Text & Pattern Helpers

struct TextNode {
    let text: String
    let role: String
    let frame: CGRect
    let element: AXUIElement
}

func collectTextNodes(_ root: AXUIElement, maxDepth: Int = 10, depth: Int = 0, out: inout [TextNode]) {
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
        if !text.isEmpty && (text.count <= 40) {
            out.append(TextNode(text: text, role: role, frame: frame, element: root))
        }
    }

    for child in axChildren(root) {
        collectTextNodes(child, maxDepth: maxDepth, depth: depth + 1, out: &out)
    }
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

// MARK: - Pane Discovery (Geometry + Role Based)

struct PaneContainer {
    let element: AXUIElement
    let role: String
    let frame: CGRect
    let rowCount: Int
}

func collectListContainers(_ root: AXUIElement, maxDepth: Int = 10, depth: Int = 0, out: inout [PaneContainer]) {
    if depth > maxDepth { return }
    let role = axRole(root)
    if role == (kAXTableRole as String) || role == (kAXOutlineRole as String) || role == (kAXListRole as String) {
        if let f = axFrame(root), f.width >= 140 && f.height >= 160 {
            let rows = axRows(root)
            out.append(PaneContainer(element: root, role: role, frame: f, rowCount: rows.count))
            // Do not treat embedded message cards as peer conversation panes.
            return
        }
    }
    for child in axChildren(root) {
        collectListContainers(child, maxDepth: maxDepth, depth: depth + 1, out: &out)
    }
}

func findChatListContainer(win: WindowInfo) -> PaneContainer? {
    var lists: [PaneContainer] = []
    collectListContainers(win.element, out: &lists)
    let leftBoundary = win.frame.minX + win.frame.width * 0.45
    let leftLists = lists.filter { $0.frame.minX < leftBoundary && $0.frame.width <= win.frame.width * 0.48 }
    return leftLists.sorted { a, b in
        if a.frame.height != b.frame.height { return a.frame.height > b.frame.height }
        return a.rowCount > b.rowCount
    }.first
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

func findComposerTextArea(win: WindowInfo, chatList: PaneContainer?, forRead: Bool = false) -> AXUIElement? {
    var found: [(AXUIElement, CGRect)] = []
    func walk(_ el: AXUIElement, depth: Int) {
        if depth > 12 { return }
        let role = axRole(el)
        if role == (kAXTableRole as String) || role == (kAXListRole as String) || role == (kAXOutlineRole as String) { return }
        if role == (kAXTextAreaRole as String) || role == (kAXTextFieldRole as String) {
            if let f = axFrame(el), f.width >= 180 && f.height >= 24 {
                let minX = (chatList?.frame.maxX ?? (win.frame.minX + win.frame.width * 0.25)) - 20
                let minY = win.frame.minY + win.frame.height * 0.48
                guard f.minX >= minX && f.minY >= minY else { return }
                let enabled = axBool(el, kAXEnabledAttribute as String)
                var settable: DarwinBoolean = false
                let check = enabled == nil && forRead
                let writable = check && AXUIElementIsAttributeSettable(el, kAXValueAttribute as CFString, &settable) == .success && settable.boolValue
                if readableComposer(enabled: enabled, textArea: role == (kAXTextAreaRole as String),
                                    writable: writable, readable: check && axCopyValue(el, kAXValueAttribute as String) is String,
                                    forRead: forRead) {
                    found.append((el, f))
                }
            }
        }
        for c in axChildren(el) {
            walk(c, depth: depth + 1)
        }
    }
    walk(win.element, depth: 0)
    return found.count == 1 ? found.first?.0 : nil
}

func findActiveChatHeader(win: WindowInfo, chatList: PaneContainer?) -> String {
    let minX = (chatList?.frame.maxX ?? (win.frame.minX + win.frame.width * 0.25)) - 10
    let maxY = win.frame.minY + 88
    var headerTexts: [TextNode] = []

    // Walk window header containers ONLY — strictly skip AXScrollArea / AXTable / AXOutline / AXList
    // so offscreen/scrolled-up message rows inside message_list never pollute the active chat header.
    func walkHeader(_ el: AXUIElement, depth: Int) {
        if depth > 7 { return }
        let role = axRole(el)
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
    let selected: Bool
    let frame: CGRect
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
        collectTextNodes(row, maxDepth: 8, out: &nodes)

        // Also check row's own AXDescription / AXTitle as fallback
        let rowDesc = axString(row, kAXDescriptionAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
        let rowTitle = axString(row, kAXTitleAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
        let selected = axBool(row, kAXSelectedAttribute as String) ?? false

        var name = ""
        var subtitle = ""
        var preview = ""
        var timeText = ""
        var unreadCount = 0

        let sortedNodes = nodes.sorted { a, b in
            if abs(a.frame.minY - b.frame.minY) > 8 { return a.frame.minY < b.frame.minY }
            return a.frame.minX < b.frame.minX
        }

        // Extract numeric unread badges from any role (including badges inside buttons/images)
        for node in sortedNodes {
            if let badge = parseUnreadBadge(node.text), node.frame.width < 46 {
                unreadCount = max(unreadCount, badge)
            }
        }

        // Strictly use real text roles for chat name/subtitle/preview — never AXImage descriptions
        // such as "avatar face chat" or "icon conversation phone"!
        let textNodes = sortedNodes.filter { node in
            node.role == (kAXStaticTextRole as String)
                || node.role == (kAXTextFieldRole as String)
                || node.role == (kAXTextAreaRole as String)
        }

        var nameY: CGFloat? = nil
        for node in textNodes {
            let t = node.text
            if let badge = parseUnreadBadge(t), node.frame.width < 46 {
                unreadCount = max(unreadCount, badge)
                continue
            }
            if isTimeLikeText(t) && node.frame.maxX > rowFrame.minX + rowFrame.width * 0.55 {
                if timeText.isEmpty { timeText = t }
                continue
            }
            if name.isEmpty {
                name = t
                nameY = node.frame.minY
            } else if let ny = nameY, abs(node.frame.minY - ny) <= 8 && subtitle.isEmpty && t.count <= 24 {
                subtitle = t
            } else if preview.isEmpty {
                preview = t
            }
        }

        if name.isEmpty && !rowTitle.isEmpty {
            name = rowTitle
        } else if name.isEmpty && !rowDesc.isEmpty {
            let parts = rowDesc.split(separator: ",").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            name = parts.first ?? rowDesc
            if parts.count > 1 { preview = parts.dropFirst().joined(separator: " ") }
        }

        if unreadCount == 0, let badgeFromDesc = parseUnreadBadge(rowDesc) {
            unreadCount = badgeFromDesc
        }

        if !name.isEmpty {
            let hasUnreadDot = axChildren(row).contains { child in
                guard axRole(child) == (kAXButtonRole as String), let box = axFrame(child) else { return false }
                return isUnreadDot(xOffset: box.minX - rowFrame.minX, size: box.size,
                                   title: axString(child, kAXTitleAttribute as String))
            }
            result.append(ChatRowInfo(
                element: row,
                name: name,
                subtitle: subtitle,
                preview: preview,
                timeText: timeText,
                unreadCount: unreadCount,
                hasUnreadDot: hasUnreadDot,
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

func parseMessages(messageList: PaneContainer, window: WindowInfo, chatName: String, limit: Int,
                   allowPartial: Bool) -> (rows: [ParsedMessage], partial: Bool)? {
    let clip = viewport(messageList, window: window)
    let visible = axRows(messageList.element).filter { row in
        guard let frame = axFrame(row), frame.width > 0, frame.height > 0 else { return false }
        return clip.intersects(frame)
    }
    // Require the actual last row of the AX table to be on-screen and fully
    // revealed at the lower edge. AXVisibleRows alone cannot establish this.
    guard let last = visible.last, let lastFrame = axFrame(last), lastFrame.maxY <= clip.maxY + 2,
          let all = axCopyValue(messageList.element, kAXRowsAttribute as String) as? [AXUIElement],
          let end = all.last, CFEqual(last, end) else { return nil }
    var tail = MessageTail()
    for row in visible.suffix(limit + 10) {
        var nodes: [TextNode] = []
        collectTextNodes(row, maxDepth: 9, out: &nodes)
        var parts = nodes.filter { node in
            [kAXStaticTextRole as String, kAXTextAreaRole as String, kAXTextFieldRole as String].contains(node.role)
        }.sorted { a,b in
            if a.frame.minY != b.frame.minY { return a.frame.minY < b.frame.minY }
            return a.frame.minX < b.frame.minX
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
                    guard standaloneImageAllowed(readOnly: allowPartial, images: images.count,
                                                 children: children.count, labels: parts.count),
                          let rect = axFrame(images[0]), let rowFrame = axFrame(row),
                          let side = imageBubbleSide(rect, row: rowFrame, pane: clip) else { return nil }
                    if let label = parts.first {
                        guard children.contains(where: { CFEqual($0, label.element) }),
                              inlineTimeLabel(label.frame, in: clip, text: label.text,
                                              isStatic: label.role == (kAXStaticTextRole as String),
                                              bodyTop: rect.minY) else { return nil }
                        tail.time = label.text
                    }
                    tail.rows.append(ParsedMessage(direction: side,
                        sender: side == "inbound" ? chatName : "Me",
                        text: "[图片]", msgType: "image", timeText: tail.time))
                    continue
                }
                if clockOnly && (children.count != 1 || !CFEqual(children[0], parts[0].element)) { return nil }
            } else if clockOnly && (cells.count != 1 || !CFEqual(cells[0], parts[0].element)) {
                return nil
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
            if isTimeLikeText(description) { tail.time = description; continue }
            // A WeCom row can contain only an unlabelled control. Never
            // merge the text from its two sides into one continuous window.
            guard nodes.isEmpty, description.isEmpty,
                  tail.cutBeforeUnreadable(allowPartial: allowPartial) else { return nil }
            continue
        }
        let direction = classifyBubble(primary.frame, in: clip, text: primary.text)
        if parts.count == 1 && direction == "divider" {
            tail.time = primary.text
            continue
        }
        guard direction == "inbound" || direction == "outbound" else { return nil }
        var sender = direction == "outbound" ? "Me" : chatName
        var body: [String] = []
        for part in parts {
            guard part.frame.width > 0 && part.frame.height > 0 else { return nil }
            if direction == "inbound" && parts.count > 1 && body.isEmpty &&
                part.frame.height <= 22 && part.frame.minY < primary.frame.minY - 6 {
                sender = part.text
                continue
            }
            let side = classifyBubble(part.frame, in: clip, text: part.text)
            guard side == direction else { return nil }
            body.append(part.text)
        }
        let normalized = normalizeInlineAttachments(body.joined(separator: "\n"))
        guard !normalized.text.isEmpty else { return nil }
        tail.rows.append(ParsedMessage(direction: direction, sender: sender, text: normalized.text,
            msgType: inferMediaType(normalized.text, onlyAttachment: normalized.onlyAttachment), timeText: tail.time))
    }
    return tail.window(limit: limit)
}

func contextID(_ app: NSRunningApplication, _ window: WindowInfo) -> String? {
    guard !app.isTerminated, let start = app.launchDate, let bundle = app.bundleIdentifier,
          knownWeComBundleIDs.contains(bundle), !window.minimized, isMainWeComTitle(window.title) else { return nil }
    let epoch = localDigest([[bundle, String(app.processIdentifier),
                              String(start.timeIntervalSince1970), axIdentifier(window.element)]])
    return epoch.isEmpty ? nil : epoch
}

func parentConnected() -> Bool {
    var input = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0)
    // The bridge keeps this pipe open. EOF, another command or a closed
    // parent must stop the operation before either UI mutation.
    return poll(&input, 1, 0) == 0 && getppid() != 1
}

final class LiveControls: AxControls {
    let app: NSRunningApplication
    let window: WindowInfo
    let list: PaneContainer
    let context: String
    let limit: Int
    let deadline: Double?
    let archive: Bool
    let allowPartial: Bool
    let started = ProcessInfo.processInfo.systemUptime

    init(_ app: NSRunningApplication, _ window: WindowInfo, _ list: PaneContainer, _ context: String, _ limit: Int, _ deadline: Double?, archive: Bool) {
        self.app = app
        self.window = window
        self.list = list
        self.context = context
        self.limit = limit
        self.deadline = deadline
        self.archive = archive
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
              row.name == target.name, row.subtitle == target.subtitle, !row.selected,
              (!archive || archiveMaySelect(unread: row.unreadCount, hasDot: row.hasUnreadDot)),
              composer() == "", mayAct() else { return false }
        if axActions(row.element).contains(kAXPressAction as String) {
            return mayAct() && AXUIElementPerformAction(row.element, kAXPressAction as CFString) == .success
        }
        return mayAct() && AXUIElementSetAttributeValue(row.element, kAXSelectedAttribute as CFString, kCFBooleanTrue) == .success
    }

    func sample(_ target: AxTarget) -> AxObservation? {
        let header = findActiveChatHeader(win: window, chatList: list)
        guard headerMatchesTarget(header, target.name),
              let pane = findMessageListContainer(win: window, chatList: list),
              let messages = parseMessages(messageList: pane, window: window, chatName: target.name, limit: limit, allowPartial: allowPartial),
              header == findActiveChatHeader(win: window, chatList: list) else { return nil }
        return AxObservation(target: target, header: header, atBottom: true, messages: messages.rows, partial: messages.partial)
    }

    // Resolve both controls before each final message check. No slow
    // tree traversal between the check and the write/press.
    private var fieldForAction: AXUIElement?
    private var buttonForAction: AXUIElement?
    private var expectedDraft: String?
    private func input() -> AXUIElement? {
        fieldForAction ?? findComposerTextArea(win: window, chatList: list, forRead: deadline == nil)
    }

    func composer() -> String? {
        guard let field = input() else { return nil }
        return axCopyValue(field, kAXValueAttribute as String) as? String
    }

    func write(_ text: String) -> Bool {
        guard let field = fieldForAction, axCopyValue(field, kAXValueAttribute as String) as? String == "",
              mayAct() else { return false }
        expectedDraft = text
        return AXUIElementSetAttributeValue(field, kAXValueAttribute as CFString, text as CFString) == .success
    }

    private func button() -> AXUIElement? {
        guard let field = input(), let bounds = axFrame(field) else { return nil }
        var candidates: [AXUIElement] = []
        func walk(_ element: AXUIElement, depth: Int) {
            if depth > 12 { return }
            let role = axRole(element)
            if role == (kAXTableRole as String) || role == (kAXListRole as String) || role == (kAXOutlineRole as String) { return }
            if role == (kAXButtonRole as String), let frame = axFrame(element),
               frame.minY >= bounds.minY - 20, frame.minX >= bounds.minX,
               frame.width > 0, frame.height > 0, window.frame.intersects(frame) {
                let title = axString(element, kAXTitleAttribute as String)
                let label = title.isEmpty ? axString(element, kAXDescriptionAttribute as String) : title
                if (label == "发送" || label.lowercased() == "send" || label.hasPrefix("发送(")),
                    axActions(element).contains(kAXPressAction as String) {
                    candidates.append(element)
                }
            }
            for child in axChildren(element) { walk(child, depth: depth + 1) }
        }
        walk(window.element, depth: 0)
        return candidates.count == 1 ? candidates.first : nil
    }

    func hasButton() -> Bool {
        fieldForAction = findComposerTextArea(win: window, chatList: list)
        buttonForAction = fieldForAction != nil ? button() : nil
        return buttonForAction != nil
    }

    func press() -> Bool {
        guard let control = buttonForAction, let text = expectedDraft, composer() == text,
              axBool(control, kAXEnabledAttribute as String) == true, mayAct() else { return false }
        return AXUIElementPerformAction(control, kAXPressAction as CFString) == .success
    }
}

// MARK: - Privacy-Safe AX Tree Inspector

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
    if let idx = args.firstIndex(of: name), idx + 1 < args.count {
        return args[idx + 1]
    }
    return nil
}

func hasFlag(_ name: String) -> Bool {
    return args.contains(name)
}

@main
struct WeComAx {
    static func main() {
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
        let writing = cmd == "send-verified"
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
        guard let win = findMainWeComWindow(appElement: appEl) else {
            failJSON("WINDOW_NOT_FOUND", "无法确认唯一的企业微信主窗口，请检查窗口状态。")
        }

        switch cmd {
        case "inspect":
            let depth = Int(flagValue("--depth") ?? "6") ?? 6
            let showLabels = hasFlag("--show-labels")
            let chatList = findChatListContainer(win: win)
            let msgList = findMessageListContainer(win: win, chatList: chatList)
            let composer = findComposerTextArea(win: win, chatList: chatList)
            var lists: [PaneContainer] = []
            collectListContainers(win.element, out: &lists)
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
            guard let context = contextID(app, win) else {
                failJSON("AX_CONTEXT_CHANGED", "企微窗口未就绪。")
            }
            let limit = Int(flagValue("--limit") ?? "40") ?? 40
            guard let chatList = findChatListContainer(win: win) else {
                failJSON("CHAT_LIST_NOT_FOUND", "未定位到企业微信左侧会话列表，请运行 wecom-ax inspect 协助适配")
            }
            let rows = parseChatRows(chatList: chatList, window: win, limit: max(1, min(limit, 200)))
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
            writeJSON([
                "ok": true,
                "context_id": context,
                "active_chat": findActiveChatHeader(win: win, chatList: chatList),
                "count": items.count,
                "chats": items,
            ])

        case "read-verified", "send-verified":
            let sending = cmd == "send-verified"
            let deadline = flagValue("--deadline-ms").flatMap(Double.init)
            guard args.count >= 2, let context = contextID(app, win), context == flagValue("--context-id"),
                  let chatList = findChatListContainer(win: win), let subtitle = flagValue("--subtitle") else {
                failJSON("AX_CONTEXT_CHANGED", "企微上下文不可核对。", extra: ["delivery_state":"not_attempted"])
            }
            let target = AxTarget(context: context, name: args[1], subtitle: subtitle)
            let archive = !sending && hasFlag("--archive")
            let limit = max(1, min(Int(flagValue("--limit") ?? "20") ?? 20, archive ? 200 : 20))
            let controls = LiveControls(app, win, chatList, context, limit, sending ? deadline : nil, archive: archive)
            if sending {
                guard let until = deadline, until.isFinite, let expected = flagValue("--expected-tail"),
                      let line = readLine(), let body = try? JSONDecoder().decode([String: String].self, from: Data(line.utf8)),
                      let text = body["text"] else {
                    failJSON("AX_GUARD_REQUIRED", "发送凭据缺失。", extra: ["delivery_state":"not_attempted"])
                }
                let result = guardedSend(controls, target, expectedTail: expected, text: text, dryRun: hasFlag("--dry-run"))
                if result.state == "local_visible" {
                    writeJSON(["ok":true, "delivery_state":result.state, "external_sent_id":"ax_local_" + UUID().uuidString])
                }
                writeJSON(["ok":false, "delivery_state":result.state, "error_code":result.code])
            }
            guard let read = guardedRead(controls, target, currentOnly: hasFlag("--current-only"), restore: hasFlag("--restore")) else {
                failJSON("AX_OBSERVATION_INCOMPLETE", "用户正在操作或缺少连续的会话证据。")
            }
            let messages = read.messages.map { m in
                ["direction":m.direction, "sender":m.sender, "text":m.text, "msg_type":m.msgType, "time_text":m.timeText]
            }
            writeJSON([
                "ok":true, "verified":true, "at_bottom":read.atBottom, "context_id":context,
                "chat_name":target.name, "subtitle":target.subtitle, "active_header":read.header,
                "messages":messages, "count":messages.count, "tail_token":read.token, "partial_window":read.partial,
            ])

        default:
            failJSON("AX_GUARD_REQUIRED", "请使用与当前版本匹配的企微桥。旧版读写指令已停用。")
        }
    }
}
