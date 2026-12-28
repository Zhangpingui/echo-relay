// EchoRelay — Clean-room open-source macOS Enterprise WeChat Accessibility (AXUIElement) helper
// License: MIT
// Zero external dependencies: uses only Apple Cocoa & ApplicationServices frameworks.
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
    if let val = axCopyValue(element, kAXRowsAttribute as String) as? [AXUIElement], !val.isEmpty {
        return val
    }
    if let val = axCopyValue(element, kAXVisibleRowsAttribute as String) as? [AXUIElement], !val.isEmpty {
        return val
    }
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

func findWeComApp() -> NSRunningApplication? {
    let apps = NSWorkspace.shared.runningApplications
    if let exact = apps.first(where: { app in
        guard let bid = app.bundleIdentifier else { return false }
        return knownWeComBundleIDs.contains(bid)
    }) {
        return exact
    }
    return apps.first(where: { app in
        let name = (app.localizedName ?? "").lowercased()
        return name == "企业微信" || name == "wecom" || name == "wework"
    })
}

struct WindowInfo {
    let element: AXUIElement
    let frame: CGRect
    let title: String
    let minimized: Bool
}

func isMainWeComTitle(_ title: String) -> Bool {
    let t = title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return t == "企业微信" || t == "wecom" || t == "wework"
}

func findMainWeComWindow(appElement: AXUIElement) -> WindowInfo? {
    guard let rawWins = axCopyValue(appElement, kAXWindowsAttribute as String) as? [AXUIElement] else {
        return nil
    }
    var scored: [(info: WindowInfo, score: Int)] = []
    for win in rawWins {
        let frame = axFrame(win) ?? .zero
        let title = axString(win, kAXTitleAttribute as String)
        let minimized = axBool(win, kAXMinimizedAttribute as String) ?? false
        let info = WindowInfo(element: win, frame: frame, title: title, minimized: minimized)

        var score = 0
        if frame.width >= 480 && frame.height >= 320 {
            score += 200
        }
        if isMainWeComTitle(title) {
            score += 600
        }
        if findChatListContainer(win: info) != nil {
            score += 1000
        }
        if !minimized {
            score += 100
        }
        scored.append((info: info, score: score))
    }

    return scored.sorted { a, b in
        if a.score != b.score { return a.score > b.score }
        return (a.info.frame.width * a.info.frame.height) > (b.info.frame.width * b.info.frame.height)
    }.first?.info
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

func findComposerTextArea(win: WindowInfo, chatList: PaneContainer?) -> AXUIElement? {
    var found: [(AXUIElement, CGRect)] = []
    func walk(_ el: AXUIElement, depth: Int) {
        if depth > 12 { return }
        let role = axRole(el)
        if role == (kAXTextAreaRole as String) || role == (kAXTextFieldRole as String) {
            if let f = axFrame(el), f.width >= 180 && f.height >= 24 {
                let minX = (chatList?.frame.maxX ?? (win.frame.minX + win.frame.width * 0.25)) - 20
                let minY = win.frame.minY + win.frame.height * 0.48
                let enabled = axBool(el, kAXEnabledAttribute as String) ?? true
                if enabled && f.minX >= minX && f.minY >= minY {
                    found.append((el, f))
                }
            }
        }
        for c in axChildren(el) {
            walk(c, depth: depth + 1)
        }
    }
    walk(win.element, depth: 0)
    // Prefer AXTextArea in bottom-right region with largest area
    return found.sorted { a, b in
        let aIsArea = axRole(a.0) == (kAXTextAreaRole as String)
        let bIsArea = axRole(b.0) == (kAXTextAreaRole as String)
        if aIsArea != bIsArea { return aIsArea }
        return (a.1.width * a.1.height) > (b.1.width * b.1.height)
    }.first?.0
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

func headerMatchesTarget(_ header: String, _ targetName: String) -> Bool {
    let h = header.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let t = targetName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if h.isEmpty || t.isEmpty { return false }
    return h == t
        || h.hasPrefix("\(t) ")
        || h.hasPrefix("\(t)(")
        || h.hasPrefix("\(t)（")
        || h.hasPrefix("\(t)@")
}

func waitForActiveHeaderMatch(win: WindowInfo, chatList: PaneContainer?, targetName: String, timeoutMs: Int = 750) -> String {
    let stepMs = 75
    var elapsed = 0
    var last = ""
    while elapsed <= timeoutMs {
        last = findActiveChatHeader(win: win, chatList: chatList)
        if headerMatchesTarget(last, targetName) {
            return last
        }
        usleep(useconds_t(stepMs * 1000))
        elapsed += stepMs
    }
    return last
}

// MARK: - Chat Row Parsing

struct ChatRowInfo {
    let element: AXUIElement
    let name: String
    let subtitle: String
    let preview: String
    let timeText: String
    let unreadCount: Int
    let selected: Bool
    let frame: CGRect
}

func parseChatRows(chatList: PaneContainer, limit: Int) -> [ChatRowInfo] {
    let rawRows = axRows(chatList.element)
    var result: [ChatRowInfo] = []

    for row in rawRows {
        if result.count >= limit { break }
        let rowFrame = axFrame(row) ?? .zero
        if rowFrame.height < 48 { continue }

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
            result.append(ChatRowInfo(
                element: row,
                name: name,
                subtitle: subtitle,
                preview: preview,
                timeText: timeText,
                unreadCount: unreadCount,
                selected: selected,
                frame: rowFrame
            ))
        }
    }
    return result
}

// MARK: - Message List Parsing

struct ParsedMessage {
    let direction: String
    let sender: String
    let text: String
    let msgType: String
    let timeText: String
}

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

func parseMessages(messageList: PaneContainer, chatName: String, limit: Int) -> [ParsedMessage] {
    let rawRows = axRows(messageList.element)
    let paneMidX = messageList.frame.midX
    let paneLeft = messageList.frame.minX
    let paneRight = messageList.frame.maxX
    var currentTime = ""
    var messages: [ParsedMessage] = []

    for row in rawRows {
        var nodes: [TextNode] = []
        collectTextNodes(row, maxDepth: 9, out: &nodes)

        let textNodes = nodes.filter { node in
            !node.text.isEmpty && (node.role == (kAXStaticTextRole as String) || node.role == (kAXTextAreaRole as String) || node.role == (kAXTextFieldRole as String))
        }.sorted { a, b in
            if abs(a.frame.minY - b.frame.minY) > 6 { return a.frame.minY < b.frame.minY }
            return a.frame.minX < b.frame.minX
        }

        if textNodes.isEmpty {
            let desc = axString(row, kAXDescriptionAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
            if !desc.isEmpty && isTimeLikeText(desc) {
                currentTime = desc
            }
            continue
        }

        // Single centered timestamp divider
        if textNodes.count == 1 && isTimeLikeText(textNodes[0].text) {
            currentTime = textNodes[0].text
            continue
        }

        // Geometric inbound/outbound classification
        // Filter out off-screen virtualized rows whose AXFrame collapsed to width/height == 0
        // (macOS WeCom NSTableView resets off-screen bubble frames to x=paneLeft, w=0, which would
        // otherwise misclassify older outbound messages as inbound!).
        let bubbleNodes = textNodes.filter { !isTimeLikeText($0.text) }
        for n in textNodes where isTimeLikeText(n.text) {
            currentTime = n.text
        }
        guard let primary = bubbleNodes.max(by: { ($0.frame.width * $0.frame.height) < ($1.frame.width * $1.frame.height) }) else {
            continue
        }
        if primary.frame.width < 4 || primary.frame.height < 4 {
            continue
        }
        let leftGap = primary.frame.minX - paneLeft
        let rightGap = paneRight - primary.frame.maxX
        let isOutbound = (leftGap > rightGap + 40) || (primary.frame.midX > paneMidX + 45)
        let direction = isOutbound ? "outbound" : "inbound"

        var sender = isOutbound ? "Me" : chatName
        var bodyParts: [String] = []
        for n in bubbleNodes {
            // Top small label above a left-aligned bubble is usually group sender name
            if !isOutbound && bodyParts.isEmpty && bubbleNodes.count >= 2 && n.frame.height <= 22 && n.frame.minY < primary.frame.minY - 6 {
                sender = n.text
                continue
            }
            bodyParts.append(n.text)
        }

        let rawCombined = bodyParts.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        let normalized = normalizeInlineAttachments(rawCombined)
        if normalized.text.isEmpty { continue }

        messages.append(ParsedMessage(
            direction: direction,
            sender: sender,
            text: normalized.text,
            msgType: inferMediaType(normalized.text, onlyAttachment: normalized.onlyAttachment),
            timeText: currentTime
        ))
    }

    if messages.count > limit {
        return Array(messages.suffix(limit))
    }
    return messages
}

// MARK: - Selection & Safe Send

func selectChatRow(_ row: ChatRowInfo) -> Bool {
    let actions = axActions(row.element)
    if actions.contains(kAXPressAction as String) {
        if AXUIElementPerformAction(row.element, kAXPressAction as CFString) == .success {
            return true
        }
    }
    if AXUIElementSetAttributeValue(row.element, kAXSelectedAttribute as CFString, kCFBooleanTrue) == .success {
        return true
    }
    // Try pressing a child button/group inside the row
    for child in axChildren(row.element) {
        if axActions(child).contains(kAXPressAction as String) {
            if AXUIElementPerformAction(child, kAXPressAction as CFString) == .success {
                return true
            }
        }
    }
    return false
}

func postKeyCodeToPid(_ pid: pid_t, keyCode: CGKeyCode, flags: CGEventFlags = []) -> Bool {
    guard let src = CGEventSource(stateID: .hidSystemState),
          let keyDown = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: true),
          let keyUp = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: false)
    else {
        return false
    }
    if !flags.isEmpty {
        keyDown.flags = flags
        keyUp.flags = flags
    }
    keyDown.postToPid(pid)
    usleep(35_000)
    keyUp.postToPid(pid)
    return true
}

func postReturnKeyToPid(_ pid: pid_t, withCommand: Bool = false) -> Bool {
    return postKeyCodeToPid(pid, keyCode: 36, flags: withCommand ? .maskCommand : [])
}

func findChatListScrollBar(win: WindowInfo, chatList: PaneContainer) -> AXUIElement? {
    var result: AXUIElement?
    func walk(_ el: AXUIElement, depth: Int) {
        if depth > 10 || result != nil { return }
        if axRole(el) == (kAXScrollBarRole as String), let f = axFrame(el) {
            if f.height > 150 && abs(f.minX - chatList.frame.maxX) < 40 {
                result = el
                return
            }
        }
        for c in axChildren(el) {
            walk(c, depth: depth + 1)
        }
    }
    walk(win.element, depth: 0)
    return result
}

func findSearchTextField(win: WindowInfo, chatList: PaneContainer) -> AXUIElement? {
    var result: AXUIElement?
    func walk(_ el: AXUIElement, depth: Int) {
        if depth > 10 || result != nil { return }
        if axRole(el) == (kAXTextFieldRole as String), let f = axFrame(el) {
            if f.minX >= chatList.frame.minX - 20
                && f.maxX <= chatList.frame.maxX + 30
                && f.minY < chatList.frame.minY + 15
                && f.width >= 100
            {
                result = el
                return
            }
        }
        for c in axChildren(el) {
            walk(c, depth: depth + 1)
        }
    }
    walk(win.element, depth: 0)
    return result
}

enum LocateChatOutcome {
    case alreadyActive(header: String)
    case selectedRow(ChatRowInfo)
    case openedViaSearch(header: String)
    case ambiguous([ChatRowInfo])
    case notFound
}

func matchRows(_ rows: [ChatRowInfo], targetName: String, subtitleHint: String) -> [ChatRowInfo] {
    let normTarget = targetName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    var matches = rows.filter {
        $0.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == normTarget
    }
    if matches.count > 1 && !subtitleHint.isEmpty {
        let narrowed = matches.filter { $0.subtitle.lowercased().contains(subtitleHint) }
        if !narrowed.isEmpty { matches = narrowed }
    }
    return matches
}

func locateAndSelectChat(
    app: NSRunningApplication,
    win: WindowInfo,
    chatList: PaneContainer,
    targetName: String,
    subtitleHint: String,
    allowSearchFallback: Bool
) -> LocateChatOutcome {
    // Tier 1: Scan currently loaded sidebar rows
    let initialRows = parseChatRows(chatList: chatList, limit: 150)
    let initialMatches = matchRows(initialRows, targetName: targetName, subtitleHint: subtitleHint)
    if initialMatches.count > 1 {
        return .ambiguous(initialMatches)
    }
    if let hit = initialMatches.first {
        if !hit.selected {
            _ = selectChatRow(hit)
            _ = waitForActiveHeaderMatch(win: win, chatList: chatList, targetName: hit.name, timeoutMs: 750)
        }
        return .selectedRow(hit)
    }

    // Tier 1b: Already open in right-hand active chat pane?
    let currentHeader = findActiveChatHeader(win: win, chatList: chatList)
    if headerMatchesTarget(currentHeader, targetName) {
        return .alreadyActive(header: currentHeader)
    }

    // Tier 2: Sweep virtualized chat list scroll bar (top -> bottom)
    if let scrollBar = findChatListScrollBar(win: win, chatList: chatList) {
        let origVal = (axCopyValue(scrollBar, kAXValueAttribute as String) as? NSNumber)?.doubleValue
        for pos in [0.0, 0.25, 0.5, 0.75, 1.0] {
            if AXUIElementSetAttributeValue(scrollBar, kAXValueAttribute as CFString, NSNumber(value: pos)) == .success {
                usleep(140_000)
                let swept = parseChatRows(chatList: chatList, limit: 150)
                let sweptMatches = matchRows(swept, targetName: targetName, subtitleHint: subtitleHint)
                if sweptMatches.count > 1 {
                    if let orig = origVal {
                        _ = AXUIElementSetAttributeValue(scrollBar, kAXValueAttribute as CFString, NSNumber(value: orig))
                    }
                    return .ambiguous(sweptMatches)
                }
                if let hit = sweptMatches.first {
                    if !hit.selected {
                        _ = selectChatRow(hit)
                        _ = waitForActiveHeaderMatch(win: win, chatList: chatList, targetName: hit.name, timeoutMs: 750)
                    }
                    return .selectedRow(hit)
                }
            }
        }
        if let orig = origVal {
            _ = AXUIElementSetAttributeValue(scrollBar, kAXValueAttribute as CFString, NSNumber(value: orig))
            usleep(100_000)
        }
    }

    // Tier 3: Built-in WeCom search box fallback (strictly header-verified before returning!)
    if allowSearchFallback, let searchBox = findSearchTextField(win: win, chatList: chatList) {
        _ = AXUIElementSetAttributeValue(searchBox, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        usleep(80_000)
        if AXUIElementSetAttributeValue(searchBox, kAXValueAttribute as CFString, targetName as CFTypeRef) == .success {
            usleep(450_000)
            _ = postReturnKeyToPid(app.processIdentifier)
            let verifiedHeader = waitForActiveHeaderMatch(win: win, chatList: chatList, targetName: targetName, timeoutMs: 900)
            if headerMatchesTarget(verifiedHeader, targetName) {
                return .openedViaSearch(header: verifiedHeader)
            }
            // Did not match expected contact — clean up search bar safely!
            _ = AXUIElementSetAttributeValue(searchBox, kAXValueAttribute as CFString, "" as CFTypeRef)
            _ = postKeyCodeToPid(app.processIdentifier, keyCode: 53) // Escape
        }
    }

    return .notFound
}

func findSendButton(win: WindowInfo, composerFrame: CGRect?) -> AXUIElement? {
    var result: AXUIElement?
    func walk(_ el: AXUIElement, depth: Int) {
        if depth > 12 || result != nil { return }
        if axRole(el) == (kAXButtonRole as String) {
            let title = axString(el, kAXTitleAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
            let desc = axString(el, kAXDescriptionAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
            let label = !title.isEmpty ? title : desc
            if label == "发送" || label.lowercased() == "send" || label.hasPrefix("发送(") {
                if let cf = composerFrame, let bf = axFrame(el) {
                    if bf.minY >= cf.minY - 20 {
                        result = el
                        return
                    }
                } else {
                    result = el
                    return
                }
            }
        }
        for c in axChildren(el) {
            walk(c, depth: depth + 1)
        }
    }
    walk(win.element, depth: 0)
    return result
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

let axTrusted: Bool = {
    if hasFlag("--prompt") {
        let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
        return AXIsProcessTrustedWithOptions(opts)
    }
    return AXIsProcessTrusted()
}()
let wecomApp = findWeComApp()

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
            let rows = chatList.map { parseChatRows(chatList: $0, limit: 60) } ?? []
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
    failJSON("WINDOW_NOT_FOUND", "未找到企业微信主窗口（请先从菜单栏打开主窗口，可最小化或放后台）")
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
    let limit = Int(flagValue("--limit") ?? "40") ?? 40
    guard let chatList = findChatListContainer(win: win) else {
        failJSON("CHAT_LIST_NOT_FOUND", "未定位到企业微信左侧会话列表，请运行 wecom-ax inspect 协助适配")
    }
    let rows = parseChatRows(chatList: chatList, limit: max(1, min(limit, 200)))
    let items: [[String: Any]] = rows.map { r in
        [
            "name": r.name,
            "subtitle": r.subtitle,
            "preview": r.preview,
            "time_text": r.timeText,
            "unread_count": r.unreadCount,
            "selected": r.selected,
        ]
    }
    writeJSON([
        "ok": true,
        "active_chat": findActiveChatHeader(win: win, chatList: chatList),
        "count": items.count,
        "chats": items,
    ])

case "read":
    guard args.count >= 2 else {
        failJSON("INVALID_ARGS", "用法: wecom-ax read <chatName> [--subtitle <hint>] [--limit 20] [--restore]")
    }
    let targetName = args[1].trimmingCharacters(in: .whitespacesAndNewlines)
    let subtitleHint = (flagValue("--subtitle") ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let limit = Int(flagValue("--limit") ?? "20") ?? 20
    let restore = hasFlag("--restore")

    guard let chatList = findChatListContainer(win: win) else {
        failJSON("CHAT_LIST_NOT_FOUND", "未定位到企业微信会话列表")
    }
    let rows = parseChatRows(chatList: chatList, limit: 120)
    let prevSelected = rows.first(where: { $0.selected })

    var matches = rows.filter { $0.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == targetName.lowercased() }
    if matches.count > 1 && !subtitleHint.isEmpty {
        matches = matches.filter { $0.subtitle.lowercased().contains(subtitleHint) }
    }
    if matches.isEmpty {
        failJSON("CHAT_NOT_FOUND", "未在可见会话列表找到「\(targetName)」")
    }
    if matches.count > 1 {
        failJSON("AMBIGUOUS_TARGET", "会话列表存在多个同名「\(targetName)」，请提供区分备注", extra: [
            "matches": matches.map { ["name": $0.name, "subtitle": $0.subtitle] },
        ])
    }

    let targetRow = matches[0]
    let needSwitch = !targetRow.selected
    if needSwitch {
        _ = selectChatRow(targetRow)
        _ = waitForActiveHeaderMatch(win: win, chatList: chatList, targetName: targetRow.name, timeoutMs: 650)
    }

    guard let msgList = findMessageListContainer(win: win, chatList: chatList) else {
        failJSON("MESSAGE_LIST_NOT_FOUND", "已选中会话，但未定位到右侧消息列表")
    }
    let activeHeader = findActiveChatHeader(win: win, chatList: chatList)
    let msgs = parseMessages(messageList: msgList, chatName: targetRow.name, limit: max(1, min(limit, 100)))

    if restore, needSwitch, let prev = prevSelected {
        _ = selectChatRow(prev)
    }

    writeJSON([
        "ok": true,
        "chat_name": targetRow.name,
        "subtitle": targetRow.subtitle,
        "active_header": activeHeader,
        "count": msgs.count,
        "messages": msgs.map { m in
            [
                "direction": m.direction,
                "sender": m.sender,
                "text": m.text,
                "msg_type": m.msgType,
                "time_text": m.timeText,
            ]
        },
    ])

case "send":
    guard args.count >= 3 else {
        failJSON("INVALID_ARGS", "用法: wecom-ax send <chatName> <text> [--subtitle <hint>] [--dry-run]")
    }
    let targetName = args[1].trimmingCharacters(in: .whitespacesAndNewlines)
    let textToSend = args[2]
    let subtitleHint = (flagValue("--subtitle") ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let dryRun = hasFlag("--dry-run")

    guard !textToSend.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
        failJSON("EMPTY_TEXT", "发送正文不能为空")
    }
    guard let chatList = findChatListContainer(win: win) else {
        failJSON("CHAT_LIST_NOT_FOUND", "未定位到企业微信会话列表")
    }
    let outcome = locateAndSelectChat(
        app: app,
        win: win,
        chatList: chatList,
        targetName: targetName,
        subtitleHint: subtitleHint,
        allowSearchFallback: true
    )

    var resolvedChatName = targetName
    switch outcome {
    case .alreadyActive:
        break
    case .selectedRow(let row):
        resolvedChatName = row.name
    case .openedViaSearch:
        break
    case .ambiguous(let matches):
        failJSON("AMBIGUOUS_TARGET", "存在多个同名联系人「\(targetName)」，拒绝盲发", extra: [
            "ambiguous": true,
            "matches": matches.map { ["name": $0.name, "subtitle": $0.subtitle] },
        ])
    case .notFound:
        failJSON("CHAT_NOT_FOUND", "未在企业微信会话列表或搜索结果中找到「\(targetName)」")
    }

    let verifiedHeader = waitForActiveHeaderMatch(win: win, chatList: chatList, targetName: resolvedChatName, timeoutMs: 500)
    if !verifiedHeader.isEmpty && !headerMatchesTarget(verifiedHeader, resolvedChatName) {
        failJSON("HEADER_MISMATCH", "目标会话校验失败：预期「\(resolvedChatName)」，当前窗口标题「\(verifiedHeader)」")
    }

    guard let composer = findComposerTextArea(win: win, chatList: chatList) else {
        failJSON("COMPOSER_NOT_FOUND", "未定位到企业微信消息输入框")
    }

    if dryRun {
        writeJSON([
            "ok": true,
            "dry_run": true,
            "chat_name": resolvedChatName,
            "verified_header": verifiedHeader,
            "composer_found": true,
            "external_sent_id": "wecom_ax_dryrun_\(UUID().uuidString.prefix(12).lowercased())",
        ])
    }

    func composerIsEmpty() -> Bool {
        return axString(composer, kAXValueAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    func waitComposerCleared(timeoutMs: Int = 450) -> Bool {
        var elapsed = 0
        while elapsed <= timeoutMs {
            if composerIsEmpty() { return true }
            usleep(75_000)
            elapsed += 75
        }
        return composerIsEmpty()
    }

    _ = AXUIElementSetAttributeValue(composer, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    usleep(80_000)
    let setErr = AXUIElementSetAttributeValue(composer, kAXValueAttribute as CFString, textToSend as CFTypeRef)
    usleep(80_000)
    let readBack = axString(composer, kAXValueAttribute as String)

    if setErr != .success || readBack.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        failJSON("COMPOSER_WRITE_FAILED", "输入框拒绝 AXValue 直接写入（err=\(setErr.rawValue)），已中止发送防止发出空消息")
    }

    // Attempt 1: Non-intrusive background dispatch (AXPress Send button or background Return)
    var sentConfirmed = false
    if let sendBtn = findSendButton(win: win, composerFrame: axFrame(composer)),
       AXUIElementPerformAction(sendBtn, kAXPressAction as CFString) == .success {
        sentConfirmed = waitComposerCleared(timeoutMs: 500)
    } else {
        _ = postReturnKeyToPid(app.processIdentifier, withCommand: false)
        sentConfirmed = waitComposerCleared(timeoutMs: 450)
        // If Return inserted a newline, WeCom's send shortcut is Cmd+Return
        if !sentConfirmed {
            let cur = axString(composer, kAXValueAttribute as String)
            if cur.count > textToSend.count {
                _ = AXUIElementSetAttributeValue(composer, kAXValueAttribute as CFString, textToSend as CFTypeRef)
                usleep(60_000)
                _ = postReturnKeyToPid(app.processIdentifier, withCommand: true)
                sentConfirmed = waitComposerCleared(timeoutMs: 450)
            }
        }
    }

    // Attempt 2: If WeCom ignored background CGEvent while inactive/minimized,
    // briefly raise WeCom, verify header again, dispatch Return/Cmd+Return, and restore previous app.
    if !sentConfirmed {
        let prevFrontApp = NSWorkspace.shared.frontmostApplication
        if win.minimized {
            _ = AXUIElementSetAttributeValue(win.element, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
            usleep(350_000)
        }
        _ = AXUIElementPerformAction(win.element, kAXRaiseAction as CFString)
        if !app.activate(options: []), let bundleURL = app.bundleURL {
            let cfg = NSWorkspace.OpenConfiguration()
            cfg.activates = true
            let sem = DispatchSemaphore(value: 0)
            NSWorkspace.shared.openApplication(at: bundleURL, configuration: cfg) { _, _ in
                sem.signal()
            }
            _ = sem.wait(timeout: .now() + .milliseconds(450))
        }
        usleep(220_000)

        let recheckHeader = findActiveChatHeader(win: win, chatList: chatList)
        if !recheckHeader.isEmpty && !headerMatchesTarget(recheckHeader, resolvedChatName) {
            if let prev = prevFrontApp, prev.processIdentifier != app.processIdentifier {
                _ = prev.activate(options: [])
            }
            failJSON("HEADER_MISMATCH", "发送前二次校验失败：预期「\(resolvedChatName)」，当前窗口「\(recheckHeader)」")
        }

        _ = AXUIElementSetAttributeValue(composer, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        _ = AXUIElementSetAttributeValue(composer, kAXValueAttribute as CFString, textToSend as CFTypeRef)
        usleep(80_000)
        _ = postReturnKeyToPid(app.processIdentifier, withCommand: false)
        sentConfirmed = waitComposerCleared(timeoutMs: 500)

        if !sentConfirmed {
            _ = AXUIElementSetAttributeValue(composer, kAXValueAttribute as CFString, textToSend as CFTypeRef)
            usleep(60_000)
            _ = postReturnKeyToPid(app.processIdentifier, withCommand: true)
            sentConfirmed = waitComposerCleared(timeoutMs: 500)
        }

        if let prev = prevFrontApp, prev.processIdentifier != app.processIdentifier {
            _ = prev.activate(options: [])
        }
    }

    if !sentConfirmed {
        // Clear lingering draft text so it isn't accidentally sent later
        _ = AXUIElementSetAttributeValue(composer, kAXValueAttribute as CFString, "" as CFTypeRef)
        failJSON("SEND_NOT_CONFIRMED", "已写入输入框，但企业微信未响应回车发送（请确认企业微信窗口未被锁屏/模态弹窗遮挡，且发送快捷键为 Enter 或 Cmd+Enter）")
    }

    writeJSON([
        "ok": true,
        "dry_run": false,
        "chat_name": resolvedChatName,
        "verified_header": verifiedHeader,
        "external_sent_id": "wecom_ax_sent_\(UUID().uuidString.prefix(12).lowercased())",
    ])

default:
    failJSON("UNKNOWN_COMMAND", "未知子命令: \(cmd)。支持: status | inspect | chats | read | send")
}
