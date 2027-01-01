import Foundation

let first = AxTarget(context: "one", name: "甲", subtitle: "一组")
let second = AxTarget(context: "one", name: "乙", subtitle: "")
let message = ParsedMessage(direction: "inbound", sender: "甲", text: "好", msgType: "text", timeText: "")
let old = ParsedMessage(direction: "outbound", sender: "Me", text: "收到", msgType: "text", timeText: "")

final class Fixture: AxControls {
    var current: AxTarget? = first
    var active = true
    var draft: String? = ""
    var wrongHeader = false
    var atBottom = true
    var partial = false
    var recentWindow = false
    var canSend = true
    var writeResult = true
    var pressResult = true
    var rows = [old, message]
    var otherRows = [ParsedMessage(direction: "inbound", sender: "乙", text: "另一条", msgType: "text", timeText: "")]
    var log: [String] = []
    var blockReturn = false
    var ignoreReturn = false
    var afterWrite: (() -> Void)?
    var afterPress: (() -> Void)?
    var onRead: (() -> Void)?
    var preparing: (() -> Void)?

    func selected() -> AxTarget? { current }
    func mayAct() -> Bool { active }
    func composer() -> String? { draft }
    func hasButton() -> Bool {
        preparing?()
        return canSend
    }
    func select(_ target: AxTarget) -> Bool {
        log.append("select-" + target.name)
        if target == second && blockReturn { return false }
        if target == second && ignoreReturn { return true }
        current = target
        return true
    }
    func sample(_ target: AxTarget) -> AxObservation? {
        guard let actual = current else { return nil }
        onRead?()
        let observation = AxObservation(
            target: actual, header: wrongHeader ? "甲@公司" : actual.name, atBottom: atBottom,
            messages: actual == first ? rows : otherRows,
            partial: partial)
        return recentWindow ? observation.withRecentWindow() : observation
    }
    func write(_ text: String) -> Bool {
        log.append("write")
        draft = text
        afterWrite?()
        return writeResult
    }
    func press() -> Bool {
        log.append("press")
        draft = ""
        afterPress?()
        return pressResult
    }
    func pause() {}
    func send(dry: Bool = false) -> String {
        guardedSend(self, first, expectedTail: baseline, text: "收到", dryRun: dry).state
    }
}
let baseline = AxObservation(target: first, header: "甲", atBottom: true, messages: [old, message]).token

@main
struct SafetyTests {
    static func prewriteChecks() {
        let idle = Fixture()
        idle.active = false
        let held = guardedSend(idle, first, expectedTail: baseline, text: "收到", dryRun: false)
        precondition(held.checkingDeadline(1101, now: 1000).code == "AX_PREWRITE_HOLD")
        for (deadline, now) in [(1100.0, 1000.0), (900, 1000), (.infinity, 1000), (1200, .nan), (1200, 0)] {
            let result = held.checkingDeadline(deadline, now: now)
            precondition(result.state == "not_attempted" && result.code == "AX_RECHECK_FAILED")
        }
        for (token, text) in [("", "收到"), ("bad-token", "收到"), (baseline, "  ")] {
            let f = Fixture()
            f.active = false
            let result = guardedSend(f, first, expectedTail: token, text: text, dryRun: false)
            precondition(result.state == "not_attempted" && result.code == "AX_RECHECK_FAILED" && f.log.isEmpty)
        }
        for reason in ["lost", "draft", "user", "partial", "changed", "outbound", "partialReply", "partialChanged"] {
            let f = Fixture()
            f.preparing = { [unowned f] in
                switch reason {
                case "lost": f.atBottom = false
                case "user": f.active = false
                case "draft": f.draft = "使用者文字"
                case "partial": f.partial = true
                case "changed": f.rows.append(message)
                case "partialReply": f.partial = true; f.rows.append(old)
                case "partialChanged": f.partial = true; f.rows = f.otherRows
                default: f.rows.append(old)
                }
            }
            let result = guardedSend(f, first, expectedTail: baseline, text: "收到", dryRun: false)
            let expected = ["changed", "outbound", "partialReply", "partialChanged"].contains(reason)
                ? "AX_RECHECK_FAILED" : "AX_PREWRITE_HOLD"
            precondition(result.state == "not_attempted" && result.code == expected && f.log.isEmpty, reason)
        }
        for replied in [false, true] {
            let f = Fixture()
            f.partial = true
            if replied { f.rows.append(old) }
            let result = guardedSend(f, first, expectedTail: baseline, text: "收到", dryRun: false)
            precondition(result.code == (replied ? "AX_RECHECK_FAILED" : "AX_PREWRITE_HOLD") && f.log.isEmpty)
        }
        let failed = Fixture()
        failed.writeResult = false
        failed.afterWrite = { [unowned failed] in failed.draft = "人工修改" }
        let written = guardedSend(failed, first, expectedTail: baseline, text: "收到", dryRun: false)
        precondition(written.state == "not_attempted" && written.code == "AX_CHECK_DRAFT")
        precondition(written.checkingDeadline(900, now: 1000).code == written.code)
        precondition(failed.log == ["write"] && failed.draft == "人工修改")
        let pressed = Fixture()
        pressed.pressResult = false
        let uncertain = guardedSend(pressed, first, expectedTail: baseline, text: "收到", dryRun: false)
        precondition(uncertain.state == "unknown" && uncertain.code == "SEND_OUTCOME_UNKNOWN")
        precondition(uncertain.checkingDeadline(900, now: 1000).code == uncertain.code)
        precondition(pressed.log == ["write", "press"])
    }

    static func minimizedSendChecks() {
        let epoch = String(repeating: "e", count: 64)
        let base = ["send-verified", "甲", "--subtitle", "--dry-run", "--context-id", epoch,
                    "--expected-tail", String(repeating: "a", count: 64), "--deadline-ms", "2000",
                    "--current-only", "--recent-window"]
        func refuse(_ args: [String], _ probe: String?, text: String? = "reply",
                    current: Bool = true, afterCheck: Double = 1000) -> AxSendResult {
            var checked = false
            let result = AxSendResult.minimizedRefusal(args, epoch: probe, readText: { text }, current: {
                precondition($0 == epoch)
                checked = true
                return current
            }, now: { checked ? afterCheck : 1000 })
            precondition(result.state == "not_attempted")
            if result == .hold { precondition(checked) }
            return result
        }
        precondition(refuse(base, epoch) == .hold)
        precondition(refuse(base + ["--verified-return"], epoch) == .hold)
        precondition(refuse(base, epoch, current: false).code == "AX_CONTEXT_CHANGED")
        precondition(refuse(base, epoch, afterCheck: 1900) == .denied)
        for text in [nil, "", "   \n"] {
            precondition(refuse(base, epoch, text: text) == .denied)
        }
        for probe in [nil, String(repeating: "c", count: 64)] {
            let result = AxSendResult.minimizedRefusal(base, epoch: probe,
                readText: { preconditionFailure("unbound window must not read a payload") },
                current: { _ in false }, now: { 1000 })
            precondition(result.state == "not_attempted" && result.code == "AX_CONTEXT_CHANGED")
        }
        for (index, value) in [(0, "read-verified"), (1, " "), (7, "tail"), (9, "1100"), (9, "nan")] {
            var bad = base
            bad[index] = value
            precondition(refuse(bad, epoch) == .denied)
        }
        precondition(refuse(base + ["--dry-run"], epoch) == .denied)
        precondition(refuse(base + ["--recent-window"], epoch) == .denied)
    }

    static func sendArgumentChecks() {
        let base = ["send-verified", "甲", "--subtitle", "一组", "--context-id", "epoch",
                    "--expected-tail", "tail", "--deadline-ms", "1000000"]
        let dispatch = ["--recent-window", "--verified-return"]
        precondition(validSendArguments(base))
        precondition(validSendArguments(base + ["--current-only", "--recent-window"]))
        precondition(validSendArguments(base + ["--dry-run", "--limit", "20"]))
        precondition(validSendArguments(base + dispatch))
        precondition(validSendArguments(base + ["--current-only"] + dispatch))
        for bad in [
            ["--verified-return"], ["--verified-return", "--recent-window"],
            ["--recent-window", "--verified-return=true"], ["--limit", "--verified-return"],
            dispatch + ["--current-only"], dispatch + ["--verified-return"],
            ["--current-only", "--current-only"] + dispatch,
            ["--dry-run"] + dispatch, ["--subtitle", "二组"] + dispatch,
        ] {
            precondition(!validSendArguments(base + bad), "invalid dispatch accepted")
        }
        for label in ["--verified-return", "--current-only", "--dry-run", "--recent-window", "--subtitle", "--context-id"] {
            var named = base
            named[1] = label
            named[3] = label
            precondition(validSendArguments(named))
            precondition(verifiedOptionIndex(named, "--subtitle") == 2)
            precondition(verifiedOptionIndex(named, "--context-id") == 4)
            precondition(verifiedOptionIndex(named, "--verified-return") == nil)
            precondition(verifiedOptionIndex(named, "--current-only") == nil)
            precondition(verifiedOptionIndex(named, "--dry-run") == nil)
            precondition(!recentWindowRequested(named))
            precondition(validSendArguments(named + dispatch))
            precondition(verifiedOptionIndex(named + dispatch, "--verified-return") == 11)
        }
    }

    static func staleResizedTableChecks() {
        // The old table can repaint its viewport before the newly selected
        // conversation loads. Sender and time labels may already be different.
        let sameBody = ParsedMessage(direction: "inbound", sender: "乙", text: "好", msgType: "text", timeText: "10:00")
        for (prior, target, shortPrior, shortTarget) in [
            ([sameBody, old, sameBody], [old, message], true, false),
            ([sameBody, old, sameBody], [old, message], false, false),
            ([sameBody], [old, message], false, false),
            ([old, sameBody], [message, old, message], false, true),
        ] {
            let f = Fixture()
            f.current = second
            f.otherRows = prior
            f.rows = target
            f.recentWindow = true
            f.onRead = { [unowned f] in f.partial = f.current == second ? shortPrior : shortTarget }
            let trace = ReadDiagnostics()
            precondition(guardedRead(f, first, currentOnly: false, restore: true, trace: trace) == nil,
                         "repainted old table must not authorize a read")
            precondition(trace.payload["observation_reason"] as? String == "stale_table")
            precondition(f.current == second && f.log == ["select-甲", "select-乙"])
            let proof = AxObservation(target: first, header: first.name, atBottom: true,
                                      messages: target, partial: shortTarget).withRecentWindow().token
            precondition(!proof.isEmpty)
            f.log = []
            let send = guardedSend(f, first, expectedTail: proof, text: "收到", dryRun: false)
            precondition(send.state == "not_attempted" && f.log == ["select-甲"])
        }
        // Once genuinely different content appears, still demand two observations.
        let f = Fixture()
        f.current = second
        f.otherRows = [sameBody, old, sameBody]
        f.recentWindow = true
        var reads = 0
        f.onRead = { [unowned f] in
            guard f.current == first else { return }
            reads += 1
            if reads > 2 { f.rows = [message, message] }
        }
        let read = guardedRead(f, first, currentOnly: false, restore: true)
        precondition(read?.messages == [message, message] && reads == 4 && f.current == second)
    }

    static func passiveChecks() {
        let context = localDigest([["synthetic", "epoch"]])
        let args = ["read-passive", "甲", "--subtitle", "一组", "--probe-context", context, "--limit", "20"]
        let request = PassiveReadRequest(args)!
        precondition(PassiveReadRequest(args + ["--restore"]) == nil)
        precondition(PassiveReadRequest(args + ["--verified-return"]) == nil)
        for (index, wrong) in [(0, "read-verified"), (1, ""), (2, "--context-id"), (3, "--watch"),
                               (4, "--context-id"), (5, "none"), (7, "0"), (7, "21")] {
            var invalid = args
            invalid[index] = wrong
            precondition(PassiveReadRequest(invalid) == nil)
        }
        let row = WatchRow(name: "甲", subtitle: "一组", selected: true, unreadCount: 0, hasUnreadDot: false)
        let other = WatchRow(name: "甲", subtitle: "二组", selected: false, unreadCount: 1, hasUnreadDot: false)
        let extra = WatchRow(name: "乙", subtitle: "", selected: true, unreadCount: 0, hasUnreadDot: false)
        precondition(request.matches(rows: [row], header: "甲"))
        precondition(!request.matches(rows: [], header: "甲"))
        precondition(!request.matches(rows: [row, other], header: "甲"))
        precondition(!request.matches(rows: [row, extra], header: "甲"))
        precondition(!request.matches(rows: [row], header: "乙"))
        precondition(!request.matches(rows: [other], header: "甲"))
        precondition(!request.matches(rows: [extra], header: "甲"))
        let good = AxObservation(target: request.target, header: "甲", atBottom: true, messages: [old, message],
                                 scope: .full)
        var partial = good
        partial.partial = true
        let changed = AxObservation(target: request.target, header: "甲", atBottom: true, messages: [old],
                                    scope: .full)
        let scrolled = AxObservation(target: request.target, header: "甲", atBottom: false, messages: [message],
                                     scope: .full)
        let stale = AxObservation(target: first, header: "甲", atBottom: true, messages: [old, message], scope: .full)
        for bad in [partial, changed, scrolled, stale] {
            var samples = [good, bad]
            precondition((try? request.verify(sample: { samples.removeFirst() }, pause: {})) == nil)
        }
        var reads = 0
        var pauses = 0
        let response = try! request.verify(sample: { reads += 1; return good }, pause: { pauses += 1 })
        precondition(reads == 2 && pauses == 1)
        precondition(Set(response.keys) == ["ok", "observe_only", "window_minimized", "probe_context_id",
            "verified", "at_bottom", "chat_name", "active_header", "subtitle", "messages", "partial_window", "recent_window"])
        precondition(response["probe_context_id"] as? String == context)
        precondition(response["partial_window"] as? Bool == false && response["recent_window"] as? Bool == false)
        precondition(JSONSerialization.isValidJSONObject(response))
        let marker = ParsedMessage(direction: "inbound", sender: "甲", text: "[图片]", msgType: "image",
                                   timeText: "", inlineMarker: "[图片]")
        let recent = AxObservation(target: request.target, header: "甲", atBottom: true,
                                   messages: [marker, old, message], scope: .recent)
        let short = try! request.verify(sample: { recent }, pause: {})
        let bubbles = short["messages"] as! [[String: String]]
        precondition(short["recent_window"] as? Bool == true && Set(short.keys) == Set(response.keys))
        precondition(bubbles.count == 3 && bubbles.allSatisfy {
            Set($0.keys) == ["direction", "sender", "text", "msg_type", "time_text"]
        })
        for reason in ["scope", "time", "marker", "opaque", "gap", "legacy"] {
            var bad = recent
            switch reason {
            case "scope": bad.scope = .full
            case "time": bad.messages[2] = ParsedMessage(direction: "inbound", sender: "甲", text: "好",
                                                         msgType: "text", timeText: "09:00")
            case "marker": bad.messages[0].inlineMarker = "[表情]"
            case "opaque": bad.messages[0].inlineMarker = nil
            case "gap": bad.messages.removeFirst()
            default: bad.scope = .legacy
            }
            var samples = [recent, bad]
            do {
                _ = try request.verify(sample: { samples.removeFirst() }, pause: {})
                preconditionFailure("accepted invalid passive sample: \(reason)")
            } catch let error as PassiveReadError {
                precondition(error == (["scope", "time", "marker"].contains(reason) ? .unstable : .incomplete))
            } catch { preconditionFailure("unexpected passive error") }
        }
    }

    static func suffixChecks() {
        for command in ["read-verified", "send-verified"] {
            precondition(recentWindowRequested([command, "甲", "--subtitle", "组", "--recent-window"]))
            precondition(!recentWindowRequested([command, "--recent-window", "--subtitle", "--recent-window"]))
        }
        precondition(!recentWindowRequested(["chats", "--limit", "60", "--recent-window"]))
        var tail = MessageTail()
        tail.time = "10:00"
        tail.rows = [old]
        precondition(!tail.cutBeforeUnreadable(allowed: false, rowsAfter: 5))
        precondition(tail.cutBeforeUnreadable(allowed: true, rowsAfter: 5))
        precondition(tail.partial && tail.time.isEmpty && tail.rows.isEmpty)
        tail.rows += [message, old]
        tail.time = "11:30"
        precondition(tail.cutBeforeUnreadable(allowed: true, rowsAfter: 2))
        tail.rows += [message, message]
        let suffix = tail.window(limit: 20)!
        precondition(suffix.partial && suffix.rows.count == 2 && tail.time.isEmpty)
        precondition(!tail.cutBeforeUnreadable(allowed: true, rowsAfter: 0))
        precondition(tail.window(limit: 20) == nil)
        let f = Fixture()
        f.partial = true
        let read = guardedRead(f, first, currentOnly: true, restore: true)
        precondition(read?.partial == true && read?.token == "")
        precondition(f.send() == "not_attempted" && f.log.isEmpty)

        func view(_ rows: [ParsedMessage], broken: Bool) -> AxObservation {
            AxObservation(target: first, header: first.name, atBottom: true, messages: rows,
                          partial: broken).withRecentWindow()
        }
        let full = view([old, message, old, message], broken: false)
        let recent = view([old, message, old, message], broken: true)
        precondition(full.scope == .full && full.messages.count == 4)
        precondition(recent.scope == .recent && recent.messages.count == 3 && !recent.partial)
        precondition(recent.token.count == 64 && recent.token != full.token)
        precondition(recent.token != view([message, old, message], broken: false).token)
        precondition(full.matching(token: recent.token)?.scope == .recent)
        precondition(recent.matching(token: full.token) == nil)
        let unknown = ParsedMessage(direction: "unknown", sender: "甲", text: "?", msgType: "text", timeText: "")
        let attachment = ParsedMessage(direction: "inbound", sender: "甲", text: "[图片]", msgType: "image", timeText: "")
        var inline = attachment
        inline.inlineMarker = inlineAttachmentMarker("\u{fffc}", textArea: true)
        precondition(inline.inlineMarker != nil)
        precondition(inlineAttachmentMarker("\u{fffc}", textArea: false) == nil)
        precondition(inlineAttachmentMarker("\u{fffc}\u{fffc}", textArea: true) == nil)
        precondition(inlineAttachmentMarker("普通文本", textArea: true) == nil)
        let marked = view([old, inline, old, message], broken: true)
        precondition(marked.scope == .recent && !marked.token.isEmpty)
        var changed = inline
        changed.inlineMarker = inlineAttachmentMarker("[图片]", textArea: true)
        precondition(marked.token != view([changed, old, message], broken: true).token)
        precondition(view([old, message, old], broken: true).confirms(previous: marked, text: "收到"))
        precondition(view([attachment, old, message], broken: true).token.isEmpty)
        precondition(view([message, inline, message], broken: true).token.isEmpty)
        precondition(view([old, message, inline], broken: true).token.isEmpty)
        let initial = view([message], broken: false)
        precondition(!initial.partial && !initial.token.isEmpty)
        precondition(view([message, old], broken: false).confirms(previous: initial, text: "收到"))
        for rows in [[old, message], [unknown, old, message], [old, attachment, message], [message, old, unknown]] {
            let incomplete = view(rows, broken: true)
            precondition(incomplete.partial && incomplete.token.isEmpty)
        }
        for broken in [true, false] {
            let echo = view([old, message, old, message, old], broken: broken)
            precondition(echo.confirms(previous: recent, text: "收到"))
        }
        precondition(!view([message, old], broken: false).confirms(previous: recent, text: "收到"))
        precondition(!view([message, message, old], broken: false).confirms(previous: recent, text: "收到"))
        // A wider echo must account for the third old bubble too if exposed.
        precondition(!view([old, old, message, old], broken: false).confirms(previous: recent, text: "收到"))
        precondition(view([inline, old, message, old], broken: false).confirms(previous: marked, text: "收到"))
        precondition(!view([changed, old, message, old], broken: false).confirms(previous: marked, text: "收到"))
        let recentUI = Fixture()
        recentUI.recentWindow = true
        recentUI.partial = true
        recentUI.rows = [old, message, old, message]
        recentUI.afterPress = { [unowned recentUI] in
            recentUI.partial = false
            recentUI.rows.append(old)
        }
        precondition(guardedSend(recentUI, first, expectedTail: recent.token, text: "收到", dryRun: false).state == "local_visible")
        precondition(recentUI.log == ["write", "press"])
        let unstable = Fixture()
        unstable.recentWindow = true
        unstable.partial = true
        unstable.rows = [old, message, old, message]
        unstable.onRead = { [unowned unstable] in unstable.rows.append(unstable.rows.count % 2 == 0 ? old : message) }
        precondition(guardedRead(unstable, first, currentOnly: true, restore: false) == nil && unstable.log.isEmpty)
        precondition(guardedRead(unstable, second, currentOnly: false, restore: true) == nil && unstable.log.isEmpty)
        let partialAnchor = Fixture()
        partialAnchor.recentWindow = true
        partialAnchor.partial = true
        precondition(guardedRead(partialAnchor, second, currentOnly: false, restore: true) == nil && partialAnchor.log.isEmpty)
        for current in ["wider", "narrower", "lost_echo", "changed_echo"] {
            let f = Fixture()
            f.recentWindow = true
            f.rows = [old, message, old, message]
            f.preparing = { [unowned f] in if current == "narrower" { f.partial = true } }
            f.afterPress = { [unowned f] in
                if current == "lost_echo" { f.rows = [message, old] }
                else if current == "changed_echo" { f.rows = [old, old, message, old] }
                else { f.rows.append(old) }
            }
            let expected = current == "narrower" ? full.token : recent.token
            let result = guardedSend(f, first, expectedTail: expected, text: "收到", dryRun: false)
            if current == "narrower" {
                precondition(result.state == "not_attempted" && f.log.isEmpty)
            } else {
                precondition(result.state == (current == "wider" ? "local_visible" : "unknown"))
                precondition(f.log == ["write", "press"])
            }
        }
    }

    static func watchChecks() {
        for title in ["发送", "Send", "SEND", "发送(Enter)"] {
            precondition(isSendControlLabel(title))
        }
        for title in ["", "转发", "发送文件", "发送给", "发送 ", "Send later"] {
            precondition(!isSendControlLabel(title))
        }
        precondition(isSendHint("发送消息") && isSendHint("Send Message"))
        precondition(!isSendHint("发送文件") && !isSendHint("Send to"))
        precondition(sendShortcutKind(character: "\r", virtualKey: nil, modifiers: 8) == "return")
        precondition(sendShortcutKind(character: "", virtualKey: 36, modifiers: 0) == "command_return")
        precondition(sendShortcutKind(character: "", virtualKey: 76, modifiers: 12) == "control_return")
        precondition(sendShortcutKind(character: "x", virtualKey: nil, modifiers: 0) == "other")
        precondition(sendShortcutKind(character: "", virtualKey: nil, modifiers: nil) == "unknown")
        // A taller icon-only navigation rail can sit left of the actual sidebar.
        let nav = SidebarEvidence(textRows: 0, layeredRows: 0, selectedRows: 0, rightPane: true)
        let chat = SidebarEvidence(textRows: 8, layeredRows: 7, selectedRows: 1, rightPane: true)
        let messages = SidebarEvidence(textRows: 6, layeredRows: 3, selectedRows: 0, rightPane: false)
        let offscreen = SidebarEvidence(textRows: 8, layeredRows: 8, selectedRows: 0, rightPane: true)
        let selectedOnly = SidebarEvidence(textRows: 1, layeredRows: 0, selectedRows: 1, rightPane: false)
        let singleLine = SidebarEvidence(textRows: 8, layeredRows: 0, selectedRows: 1, rightPane: true)
        precondition(sidebarIndex([nav, chat, messages]) == 1)
        precondition(sidebarIndex([offscreen, nav]) == 0)
        precondition(sidebarIndex([chat, chat]) == nil)
        precondition(sidebarIndex([selectedOnly]) == nil)
        precondition(sidebarIndex([offscreen, singleLine]) == nil)
        precondition(sidebarIndex([offscreen, singleLine, chat]) == 2)
        precondition(sidebarIndex([nav, messages]) == nil)
        precondition(sidebarIndex([nav]) == nil)
        precondition(sidebarIndex([]) == nil)
        let args = ["chats", "--limit", "60", "--watch"]
        precondition(isMinimizedWatch(args, minimized: true))
        precondition(!isMinimizedWatch(["chats", "--limit", "60", "--check-button"], minimized: true))
        precondition(!isMinimizedWatch(args, minimized: false))
        precondition(!isMinimizedWatch(["chats"], minimized: true))
        for other in ["status", "inspect", "read-verified", "send-verified"] {
            precondition(!isMinimizedWatch([other, "--watch"], minimized: true))
        }
        let row = CGRect(x: 8, y: 12, width: 292, height: 60)
        precondition(watchHeaderFrame(CGRect(x: 65, y: 20, width: 85, height: 18), row: row))
        for box in [CGRect(x: 65, y: 44, width: 85, height: 18), row, .zero, .null] {
            precondition(!watchHeaderFrame(box, row: row))
        }
        let probe = localDigest([["test", "pid", "start", "window"]])
        let empty = minimizedWatchSnapshot(probe: probe, rows: nil)
        precondition(empty["chat_list_found"] as? Bool == false)
        precondition((empty["chats"] as? [[String: Any]])?.isEmpty == true)
        let item = WatchRow(name: "甲", subtitle: "一组", selected: true, unreadCount: 2, hasUnreadDot: false)
        let result = minimizedWatchSnapshot(probe: probe, rows: [item])
        precondition(Set(result.keys) == ["ok", "window_minimized", "observe_only", "probe_context_id", "chat_list_found", "chats"])
        for key in ["ok", "window_minimized", "observe_only", "chat_list_found"] {
            precondition(result[key] as? Bool == true)
        }
        precondition(result["probe_context_id"] as? String == probe)
        let rows = result["chats"] as! [[String: Any]]
        precondition(rows.count == 1 && Set(rows[0].keys) == ["name", "subtitle", "selected", "unread_count", "has_unread_dot"])
        precondition(rows[0]["name"] as? String == "甲" && rows[0]["unread_count"] as? Int == 2)
        precondition(JSONSerialization.isValidJSONObject(result))

        let clip = CGRect(x: 100, y: 60, width: 500, height: 300)
        var probes = 0
        func state(_ rows: [(String, Bool)], _ header: String = "甲", _ input: WatchComposer = .empty,
                   _ messages: Bool = true, tail: CGRect? = nil) -> String {
            watchAnchorState(rows, header: header, composer: input, hasMessages: messages) {
                probes += 1
                return watchTailBelowViewport(tail, in: clip)
            }
        }
        let active = [("甲", true)]
        precondition(state([("甲", false)]) == "no_selection")
        precondition(state(active + [("乙", true)]) == "ambiguous")
        precondition(state(active + [("甲", false)]) == "ambiguous")
        precondition(state(active, "") == "unverified")
        precondition(state(active, "甲", .missing) == "no_composer")
        precondition(state(active, "甲", .draft) == "draft")
        precondition(state(active, "甲", .unknown) == "unverified")
        precondition(state(active, "甲", .empty, false) == "no_messages")
        precondition(probes == 0)
        precondition(state(active) == "ready")
        precondition(probes == 1)
        let last = CGRect(x: 100, y: 300, width: 500, height: 60)
        precondition(state(active, tail: last) == "ready")
        precondition(state(active, tail: last.offsetBy(dx: 0, dy: 2)) == "ready")
        precondition(state(active, tail: last.offsetBy(dx: 0, dy: 2.5)) == "not_at_bottom")
        precondition(state(active, tail: last.offsetBy(dx: 0, dy: 170)) == "not_at_bottom")
        // A clipped top, horizontal mismatch or missing/invalid geometry does not prove a hidden tail.
        for unknown in [CGRect(x: 100, y: 20, width: 500, height: 340),
                        last.offsetBy(dx: 500, dy: 170), last.offsetBy(dx: -500, dy: 170),
                        CGRect(x: 100, y: 500, width: -5, height: 20),
                        CGRect(x: 100, y: 500, width: 20, height: 0),
                        CGRect(x: 100, y: CGFloat.infinity, width: 20, height: 20),
                        CGRect(x: 100, y: 500, width: CGFloat.nan, height: 20),
                        .zero, .infinite, .null] {
            precondition(state(active, tail: unknown) == "ready")
        }
        for unknown in [CGRect.zero, .null, .infinite, CGRect(x: 100, y: 100, width: 60, height: -1)] {
            precondition(!watchTailBelowViewport(last, in: unknown))
        }
        let bounds = CGRect(x: 235, y: 400, width: 500, height: 130)
        var buttonScans = 0
        func unavailable(_ anchor: String, _ composer: WatchComposer, _ strict: CGRect?, matches: Bool = false) -> Bool {
            watchButtonUnavailable(anchor: anchor, composer: composer, strictBounds: strict) { frame in
                precondition(frame == bounds)
                buttonScans += 1
                return matches
            }
        }
        for anchor in ["no_selection", "ambiguous", "no_composer", "draft", "unverified", "no_messages", ""] {
            precondition(!unavailable(anchor, .empty, bounds) && !unavailable(anchor, .empty, nil))
        }
        for anchor in ["ready", "not_at_bottom"] {
            for other in [WatchComposer.missing, .draft, .unknown] {
                precondition(!unavailable(anchor, other, bounds) && !unavailable(anchor, other, nil))
            }
            // An empty field with missing AXEnabled is readable only.
            precondition(unavailable(anchor, .empty, nil))
        }
        precondition(buttonScans == 0)
        for anchor in ["ready", "not_at_bottom"] {
            precondition(unavailable(anchor, .empty, bounds))
            precondition(!unavailable(anchor, .empty, bounds, matches: true))
        }
        precondition(buttonScans == 4)
        for draft in [nil, "合成草稿"] as [String?] {
            let f = Fixture()
            f.draft = draft
            let trace = ReadDiagnostics()
            precondition(guardedRead(f, second, currentOnly: false, restore: true, trace: trace) == nil && f.log.isEmpty)
            precondition(trace.payload["observation_stage"] as? String == "original_leave")
            precondition(trace.payload["observation_reason"] as? String == (draft == nil ? "no_composer" : "draft"))
            precondition(!String(describing: trace.payload).contains("合成草稿"))
            precondition(guardedRead(f, first, currentOnly: true, restore: false) != nil && f.log.isEmpty)
        }
        let wrong = Fixture()
        wrong.atBottom = false
        let trace = ReadDiagnostics()
        precondition(guardedRead(wrong, second, currentOnly: false, restore: true, trace: trace) == nil)
        precondition(wrong.log.isEmpty && trace.payload["observation_stage"] as? String == "original_messages")
        precondition(trace.payload["observation_reason"] as? String == "not_at_bottom")
        let failed = Fixture()
        failed.current = second
        failed.rows = []
        precondition(guardedRead(failed, first, currentOnly: false, restore: true, trace: trace) == nil)
        precondition(trace.payload["observation_stage"] as? String == "target_messages")
        precondition(trace.payload["restore_verified"] as? Bool == true && failed.current == second)
        precondition(JSONSerialization.isValidJSONObject(trace.payload))
    }

    static func sidebarUnreadChecks() {
        let row = CGRect(x: 60, y: 100, width: 300, height: 64)
        let title = SidebarPart(.text, "甲", CGRect(x: 120, y: 106, width: 30, height: 18))
        let note = SidebarPart(.text, "一组", CGRect(x: 155, y: 106, width: 40, height: 18))
        let clock = SidebarPart(.text, "10:20", CGRect(x: 293, y: 106, width: 48, height: 18))
        let lower = CGRect(x: 120, y: 139, width: 36, height: 16)
        let upper = CGRect(x: 100, y: 104, width: 16, height: 16)
        let dot = CGRect(x: 100, y: 104, width: 8, height: 8)
        let base = [title, note, clock]
        for text in ["1", "99+", "3条未读", "提示有 7 条未读", "0", "99999", "普通预览"] {
            let parts = base + [SidebarPart(.text, text, lower)]
            let parsed = parseSidebarRow(parts, row: row, title: "", description: "")
            precondition(parsed.name == "甲" && parsed.subtitle == "一组" && parsed.timeText == "10:20")
            precondition(parsed.preview == text && parsed.unreadCount == 0 && !parsed.hasUnreadDot)
            precondition(!parsed.archiveUnreadUncertain)
            let summary = "甲, " + text
            let combined = parseSidebarRow(parts, row: row, title: "", description: summary)
            precondition(combined.preview == text && combined.unreadCount == 0)
            let fallback = parseSidebarRow([], row: row, title: "", description: summary)
            precondition(fallback.name == "甲" && fallback.preview == text && fallback.unreadCount == 0)
            let previewOnly = [SidebarPart(.text, text, lower)]
            for (title, description) in [("", ""), ("", text), (text, ""), ("", ", orphan")] {
                let orphan = parseSidebarRow(previewOnly, row: row, title: title, description: description)
                precondition(orphan.name.isEmpty && orphan.preview == text && orphan.unreadCount == 0)
            }
            for (title, description) in [("甲", ""), ("", summary)] {
                let recovered = parseSidebarRow(previewOnly, row: row, title: title, description: description)
                precondition(recovered.name == "甲" && recovered.preview == text && recovered.unreadCount == 0)
            }
        }
        for label in [", orphan", "0", "99999", "99+", "3 条未读"] {
            precondition(parseSidebarRow([], row: row, title: "", description: label).name.isEmpty)
        }
        for (label, count) in [("1", 1), ("99+", 99), ("5 条未读", 5)] {
            for badge in [SidebarPart(.text, label, upper), SidebarPart(.icon, label, lower)] {
                let parsed = parseSidebarRow(base + [badge, SidebarPart(.text, "2", lower)], row: row,
                                             title: "", description: "甲, 2")
                precondition(parsed.name == "甲" && parsed.preview == "2" && parsed.unreadCount == count)
                precondition(!archiveMaySelect(unread: parsed.unreadCount, hasDot: parsed.hasUnreadDot,
                                               uncertain: parsed.archiveUnreadUncertain))
            }
        }
        // Collected from a nested cell. An empty button must survive flattening, but images never imply dots.
        for (part, expected) in [(SidebarPart(.untitledButton, "", dot), true),
                                 (SidebarPart(.untitledButton, "", CGRect(x: 68, y: 108, width: 40, height: 40)), false),
                                 (SidebarPart(.icon, "", dot), false),
                                 (SidebarPart(.untitledButton, "", dot.offsetBy(dx: 80, dy: 0)), false)] {
            let parsed = parseSidebarRow(base + [part], row: row, title: "", description: "")
            precondition(parsed.hasUnreadDot == expected && parsed.unreadCount == 0)
        }
        for suspect in [SidebarPart(.text, "9", .zero), SidebarPart(.icon, "2", .zero),
                        SidebarPart(.icon, "7", upper.offsetBy(dx: -100, dy: 0)),
                        SidebarPart(.untitledButton, "", CGRect(x: 68, y: 108, width: 40, height: 40)),
                        SidebarPart(.untitledButton, "", dot.offsetBy(dx: 0, dy: -20))] {
            let parsed = parseSidebarRow(base + [suspect], row: row, title: "", description: "")
            precondition(parsed.unreadCount == 0 && !parsed.hasUnreadDot && parsed.archiveUnreadUncertain)
            precondition(!archiveMaySelect(unread: 0, hasDot: false, uncertain: parsed.archiveUnreadUncertain))
        }
        for summary in ["甲, 4 条未读", "4 条未读", "99+"] {
            let parsed = parseSidebarRow(base, row: row, title: "", description: summary)
            precondition(parsed.unreadCount == 0 && !parsed.hasUnreadDot && parsed.archiveUnreadUncertain)
            precondition(!archiveMaySelect(unread: 0, hasDot: false, uncertain: parsed.archiveUnreadUncertain))
        }
    }

    static func main() {
        prewriteChecks()
        minimizedSendChecks()
        sidebarUnreadChecks()
        sendArgumentChecks()
        staleResizedTableChecks()
        watchChecks()
        suffixChecks()
        passiveChecks()
        // TC-826. A second process can have no windows at all. A failed
        // enumeration must not be conflated with a successful empty list.
        precondition(readableWeComIndex([["企业微信","浮窗"],[]], writing: false) == 0)
        precondition(readableWeComIndex([[], ["WeCom"]], writing: false) == 1)
        precondition(readableWeComIndex([["企业微信"],[]], writing: true) == nil)
        precondition(readableWeComIndex([["企业微信"],nil], writing: false) == nil)
        precondition(readableWeComIndex([["企业微信"],["WeCom"]], writing: false) == nil)
        precondition(readableWeComIndex([["企业微信"],["浮窗"]], writing: false) == nil)
        precondition(readableWeComIndex([[],[]], writing: false) == nil)
        precondition(readableWeComIndex([["企业微信","WeCom"],[]], writing: false) == nil)
        precondition(readableWeComIndex([["WeCom"]], writing: true) == 0)
        precondition(uniqueMainWindowIndex(["菜单", "企业微信"]) == 1)
        precondition(uniqueMainWindowIndex(["企业微信", "WeCom"]) == nil)
        precondition(uniqueMainWindowIndex(["企业微信 - 第二窗口"]) == nil)
        for header in ["", "甲 乙", "甲@公司", "甲（其他）", "甲(5)丙", "乙"] {
            precondition(!headerMatchesTarget(header, "甲"))
        }
        precondition(headerMatchesTarget("甲", "甲"))
        precondition(!statusReadsWindow(["status", "--prompt"]))
        precondition(!statusReadsWindow(["status", "--permission-only"]))
        precondition(statusReadsWindow(["status"]))
        precondition(archiveMaySelect(unread: 0, hasDot: false))
        precondition(!archiveMaySelect(unread: 1, hasDot: false))
        precondition(!archiveMaySelect(unread: 0, hasDot: true))
        precondition(isUnreadDot(xOffset: 36, size: CGSize(width: 8, height: 8), title: ""))
        for size in [CGSize(width: 25, height: 8), CGSize(width: 8, height: 25), CGSize(width: 40, height: 40)] {
            precondition(!isUnreadDot(xOffset: 12, size: size, title: ""), "An avatar is not an unread dot")
        }
        precondition(!isUnreadDot(xOffset: 144, size: CGSize(width: 8, height: 8), title: ""))
        precondition(!isUnreadDot(xOffset: 20, size: CGSize(width: 8, height: 8), title: "2"))
        // TC-836. Do not let a clock conceal an image in strict checks.
        precondition(standaloneImageAllowed(readOnly: true, images: 1, children: 2, labels: 1))
        precondition(standaloneImageAllowed(readOnly: true, images: 1, children: 1, labels: 0))
        precondition(!standaloneImageAllowed(readOnly: false, images: 1, children: 2, labels: 1))
        precondition(!standaloneImageAllowed(readOnly: true, images: 2, children: 2, labels: 0))
        precondition(!standaloneImageAllowed(readOnly: true, images: 1, children: 2, labels: 0))
        // TC-834. An AXImage has no message text. Recognize only a
        // large, independently anchored image within a single message row.
        let imagePane = CGRect(x: 0, y: 0, width: 1415, height: 777)
        func media(_ x: Int, _ y: Int, _ width: Int, _ height: Int, top: Int, h: Int) -> String? {
            imageBubbleSide(CGRect(x:x,y:y,width:width,height:height),
                            row:CGRect(x:0,y:top,width:1415,height:h), pane:imagePane)
        }
        precondition(media(15, -20, 122, 122, top:-27, h:136) == "inbound")
        precondition(media(15, 336, 83, 122, top:297, h:168) == "inbound")
        precondition(media(15, 628, 122, 122, top:621, h:156) == "inbound")
        precondition(media(1278, 628, 122, 122, top:621, h:156) == "outbound")
        precondition(media(15, 628, 16, 16, top:621, h:156) == nil)
        precondition(media(640, 628, 122, 122, top:621, h:156) == nil)
        precondition(media(15, 310, 122, 122, top:621, h:156) == nil)
        precondition(media(15, -120, 122, 122, top:-127, h:136) == nil)
        // TC-831. No text, no legitimate basis for a sender or attachment type.
        var tail = MessageTail()
        tail.time = "12:30"
        tail.rows = [old]
        precondition(!tail.cutBeforeUnreadable(allowed: false, rowsAfter: 1))
        precondition(tail.cutBeforeUnreadable(allowed: true, rowsAfter: 1))
        precondition(tail.time.isEmpty && tail.rows.isEmpty && tail.partial)
        precondition(tail.window(limit: 20) == nil)
        tail.rows.append(message)
        let partial = tail.window(limit: 20)!
        let obs = AxObservation(target: first, header: first.name, atBottom: true, messages: partial.rows, partial: partial.partial)
        precondition(obs.valid(for: first) && obs.messages.count == 1 && obs.token.isEmpty)
        precondition(tail.cutBeforeUnreadable(allowed: true, rowsAfter: 1) && tail.window(limit: 20) == nil)
        // TC-830. One clipped row and two inline timestamp/header rows
        // observed with WeCom 5.0.16. These are synthetic texts.
        let view = CGRect(x: 0, y: 0, width: 1415, height: 793)
        let staticClock = CGRect(x: 677, y: -63, width: 61, height: 18)
        let inboundClock = CGRect(x: 26, y: 233, width: 42, height: 22)
        precondition(inlineTimeLabel(staticClock, in: view, text: "昨天 15:30", isStatic: true, bodyTop: -23))
        precondition(!inlineTimeLabel(staticClock, in: view, text: "12:30", isStatic: false, bodyTop: -23))
        precondition(!inlineTimeLabel(staticClock, in: view, text: "合成内容", isStatic: true, bodyTop: -23))
        precondition(!inlineTimeLabel(inboundClock, in: view, text: "12:30", isStatic: true, bodyTop: 268))
        precondition(!inlineTimeLabel(staticClock, in: view, text: "12:30", isStatic: true, bodyTop: -60))
        precondition(classifyBubble(inboundClock, in: view, text: "12:30") == "inbound")
        precondition(classifyBubble(CGRect(x:110,y:337,width:1279,height:44),in:view,text:"合成文本") == "outbound")
        precondition(readableComposer(enabled:nil, textArea:true, writable:true, readable:true, forRead:true))
        precondition(!readableComposer(enabled:nil, textArea:true, writable:true, readable:true, forRead:false))
        precondition(!readableComposer(enabled:nil, textArea:false, writable:true, readable:true, forRead:true))
        precondition(!readableComposer(enabled:false, textArea:true, writable:true, readable:true, forRead:true))
        precondition(!readableComposer(enabled:nil, textArea:true, writable:false, readable:true, forRead:true))
        precondition(!readableComposer(enabled:nil, textArea:true, writable:true, readable:false, forRead:true))
        let pane = CGRect(x: 50, y: 30, width: 500, height: 300)
        let clip = pane.intersection(CGRect(x: 60, y: 100, width: 200, height: 120))
        precondition(sidebarRowVisible(CGRect(x: 60, y: 102, width: 200, height: 52), in: clip))
        for y in [40, 80, 201, 250] {
            precondition(!sidebarRowVisible(CGRect(x: 60, y: y, width: 200, height: 52), in: clip))
        }
        precondition(!sidebarRowVisible(pane, in: .null))
        func side(_ x: Int, _ width: Int, _ text: String = "好") -> String {
            classifyBubble(CGRect(x: x, y: 55, width: width, height: 25), in: pane, text: text)
        }
        precondition(side(70, 50) == "inbound" && side(450, 50) == "outbound")
        precondition(side(275, 50) == "unknown" && side(50, 0) == "unknown" && side(0, 100) == "unknown")
        precondition(side(275, 50, "12:30") == "divider" && side(70, 50, "12:30") == "inbound")
        for reason in [
            "context", "selected", "user", "other", "empty", "draft", "unknown", "header", "bottom", "new",
            "reply", "button", "direction",
        ] {
            let f = Fixture()
            switch reason {
            case "context": f.current = AxTarget(context: "two", name: "甲", subtitle: "一组")
            case "selected": f.current = nil
            case "user": f.active = false
            case "other":
                f.current = second
                f.active = false
            case "empty": f.draft = " "
            case "draft": f.draft = "私有草稿"
            case "unknown": f.draft = nil
            case "header": f.wrongHeader = true
            case "bottom": f.atBottom = false
            case "new": f.rows.append(message)
            case "reply": f.rows.append(old)
            case "button": f.canSend = false
            default:
                f.rows.append(
                    ParsedMessage(direction: "unknown", sender: "", text: "居中", msgType: "text", timeText: ""))
            }
            let result = guardedSend(f, first, expectedTail: baseline, text: "收到", dryRun: false)
            let expected = ["new", "reply"].contains(reason) ? "AX_RECHECK_FAILED" : "AX_PREWRITE_HOLD"
            precondition(result.state == "not_attempted" && result.code == expected && f.log.isEmpty, reason)
        }

        for reason in ["input", "changed", "moved", "new", "button", "unknown"] {
            let f = Fixture()
            f.afterWrite = { [unowned f] in
                switch reason {
                case "input": f.active = false
                case "changed": f.draft = "人改过"
                case "moved": f.current = second
                case "new": f.rows.append(message)
                case "button": f.canSend = false
                default: f.draft = nil
                }
            }
            let result = guardedSend(f, first, expectedTail: baseline, text: "收到", dryRun: false)
            precondition(result.state == "not_attempted" && result.code == "AX_CHECK_DRAFT" && f.log == ["write"], reason)
            if reason == "changed" { precondition(f.draft == "人改过") }
        }
        for phase in [1, 2] {
            let f = Fixture()
            var lookups = 0
            f.preparing = { [unowned f] in
                lookups += 1
                if lookups == phase { f.rows.append(message) }
            }
            precondition(f.send() == "not_attempted")
            precondition(f.log == (phase == 1 ? [] : ["write"]), "control lookup must precede final verification")
        }
        let dry = Fixture()
        dry.current = second
        precondition(dry.send(dry: true) == "dry_run" && dry.log.isEmpty)
        precondition(guardedRead(dry, first, currentOnly: true, restore: true) == nil && dry.log.isEmpty)
        for (only, selected, actions) in [
            (true, false, [String]()), (true, true, ["write", "press"]),
            (false, false, ["select-甲", "write", "press"]),
        ] {
            let f = Fixture()
            f.current = selected ? first : second
            f.afterPress = { [unowned f] in f.rows.append(old) }
            let result = guardedSend(f, first, expectedTail: baseline, text: "收到", dryRun: false, currentOnly: only)
            precondition(result.state == (actions.isEmpty ? "not_attempted" : "local_visible"))
            precondition(f.log == actions)
        }
        for refused in [true, false] {
            let f = Fixture()
            f.current = second
            f.blockReturn = refused
            f.ignoreReturn = !refused
            let trace = ReadDiagnostics()
            precondition(guardedRead(f, first, currentOnly: false, restore: true, trace: trace) == nil)
            precondition(trace.payload["observation_stage"] as? String == "restore")
            precondition(trace.payload["restore_verified"] as? Bool == false)
            precondition(f.log == ["select-甲", "select-乙"])
        }
        for takeover in ["active", "draft", "user", "none"] {
            let f = Fixture()
            f.current = second
            f.onRead = { [unowned f] in
                if f.current != first { return }
                if takeover == "active" { f.current = nil }
                if takeover == "user" { f.active = false }
                if takeover == "draft" { f.draft = "我的草稿" }
            }
            let read = guardedRead(f, first, currentOnly: false, restore: true)
            if takeover == "none" {
                precondition(read?.token == baseline && f.log == ["select-甲", "select-乙"])
            } else {
                precondition(f.log == ["select-甲"])
                precondition(read == nil)
            }
        }
        for reason in ["header", "bottom", "context", "unknown"] {
            let f = Fixture()
            switch reason {
            case "header": f.wrongHeader = true
            case "bottom": f.atBottom = false
            case "context": f.current = AxTarget(context: "two", name: "甲", subtitle: "一组")
            default:
                f.rows.append(
                    ParsedMessage(direction: "unknown", sender: "", text: "居中", msgType: "text", timeText: ""))
            }
            precondition(guardedRead(f, first, currentOnly: true, restore: false) == nil && f.log.isEmpty)
        }
        for reply in ["none", "changed", "new", "wrong", "old", "other", "incoming"] {
            let f = Fixture()
            f.afterPress = { [unowned f] in
                switch reply {
                case "new": f.rows.append(old)
                case "changed": f.rows = [message, old]
                case "wrong":
                    f.rows.append(
                        ParsedMessage(
                            direction: "outbound", sender: "Me", text: "其他", msgType: "text", timeText: ""))
                case "old": f.rows = [old]
                case "other": f.current = second
                case "incoming": f.rows.append(message)
                default: break
                }
            }
            precondition(f.send() == (["new", "changed"].contains(reply) ? "local_visible" : "unknown"), reply)
            precondition(f.log == ["write", "press"])
        }
        print("guard checks passed")
    }
}
