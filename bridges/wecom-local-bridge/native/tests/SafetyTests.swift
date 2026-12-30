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
    var canSend = true
    var rows = [old, message]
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
        return AxObservation(
            target: actual, header: wrongHeader ? "甲@公司" : actual.name, atBottom: atBottom,
            messages: actual == first
                ? rows
                : [ParsedMessage(direction: "inbound", sender: "乙", text: "另一条", msgType: "text", timeText: "")])
    }
    func write(_ text: String) -> Bool {
        log.append("write")
        draft = text
        afterWrite?()
        return true
    }
    func press() -> Bool {
        log.append("press")
        draft = ""
        afterPress?()
        return true
    }
    func pause() {}
    func send(dry: Bool = false) -> String {
        guardedSend(self, first, expectedTail: baseline, text: "收到", dryRun: dry).state
    }
}
let baseline = AxObservation(target: first, header: "甲", atBottom: true, messages: [old, message]).token

@main
struct SafetyTests {
    static func main() {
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
        precondition(!tail.cutBeforeUnreadable(allowPartial: false))
        precondition(tail.cutBeforeUnreadable(allowPartial: true))
        precondition(tail.time.isEmpty && tail.rows.isEmpty && tail.partial)
        precondition(tail.window(limit: 20) == nil)
        tail.rows.append(message)
        let partial = tail.window(limit: 20)!
        let obs = AxObservation(target: first, header: first.name, atBottom: true, messages: partial.rows, partial: partial.partial)
        precondition(obs.valid(for: first) && obs.messages.count == 1 && obs.token.isEmpty)
        precondition(tail.cutBeforeUnreadable(allowPartial: true) && tail.window(limit: 20) == nil)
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
            precondition(f.send() == "not_attempted" && f.log.isEmpty, reason)
        }

        for reason in ["input", "changed", "moved", "new", "unknown"] {
            let f = Fixture()
            f.afterWrite = { [unowned f] in
                switch reason {
                case "input": f.active = false
                case "changed": f.draft = "人改过"
                case "moved": f.current = second
                case "new": f.rows.append(message)
                default: f.draft = nil
                }
            }
            precondition(f.send() == "not_attempted" && f.log == ["write"], reason)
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
        for refused in [true, false] {
            let f = Fixture()
            f.current = second
            f.blockReturn = refused
            f.ignoreReturn = !refused
            precondition(guardedRead(f, first, currentOnly: false, restore: true) == nil)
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
