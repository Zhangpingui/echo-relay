import Foundation

// Offline fixtures only. Do not instantiate VerifiedReturn or access a live AX process.
@main
struct VerifiedReturnTests {
    typealias Evidence = VerifiedReturn.Evidence
    typealias Check = VerifiedReturn.Check
    typealias Gate = VerifiedReturn.Gate
    typealias Step = VerifiedReturn.Step
    static let text = "收到。👍"
    static func sample(_ draft: String? = "") -> Evidence {
        Evidence(access: true, processOK: true, pid: 123, windowPID: 123, composerPID: 123,
                 windowCount: 1, mainWindow: true, modal: false, minimized: false,
                 appFocus: true, active: false, systemFocus: false, textArea: true,
                 enabledStatus: -25205, enabled: nil, writable: true,
                 count: draft?.utf16.count, selection: 0, value: draft,
                 layout: "com.apple.keylayout.ABC", secureInput: false,
                 modifiers: false, idle: true, keyDown: false, buttonDown: false)
    }

    static func main() {
        // A confirmation click can be less than 1.5 seconds old. Wait once
        // in the background, without waiting out any subsequent activity.
        var pauses = 0
        func confirmation(_ age: Double, _ release: Double, _ foreground: Int32,
                          _ after: Double, _ end: Int32) -> Bool {
            var samples: [(Int32, Double, Double)] = [(foreground, age, release), (end, after, after)]
            return VerifiedReturn.approvalIdle(target: 123, sample: { samples.removeFirst() },
                wait: { interval in
                    precondition(interval > 0 && interval <= 1.55)
                    pauses += 1
                })
        }
        precondition(confirmation(4, 4, 123, 0, 0))
        precondition(!confirmation(0.1, 0.1, 123, 2, 123))
        precondition(!confirmation(0.1, 0.8, 234, 2, 234))
        precondition(!confirmation(0.1, 0.1, 0, 2, 0))
        precondition(!confirmation(.nan, 0.1, 234, 2, 234))
        precondition(pauses == 0)
        precondition(confirmation(0.1, 0.1, 234, 1.55, 234))
        precondition(!confirmation(0.1, 0.1, 234, 1.0, 234))
        precondition(!confirmation(0.1, 0.1, 234, 2, 345))
        precondition(!confirmation(0.1, 0.1, 234, 1.52, 234))
        precondition(pauses == 4)
        precondition(VerifiedReturn.safeRole(nil) == nil)
        precondition(VerifiedReturn.safeRole("AXDialog") == "AXDialog")
        precondition(VerifiedReturn.safeRole("AXWindow") == "AXWindow")
        precondition(VerifiedReturn.safeRole("AXWindow/private") == "other")
        precondition(VerifiedReturn.safeRole("联系人、部门或草稿") == "other")
        precondition(VerifiedReturn.hasSheet(["AXGroup", "AXButton", "AXScrollArea"]) == false)
        precondition(VerifiedReturn.hasSheet(["AXGroup", "AXSheet"]) == true)
        precondition(VerifiedReturn.hasSheet([nil, "AXSheet"]) == true)
        precondition(VerifiedReturn.hasSheet(nil) == nil)
        precondition(VerifiedReturn.hasSheet([]) == nil)
        for unreadable in [nil, "", " ", "AXUnknown"] as [String?] {
            precondition(VerifiedReturn.hasSheet(["AXGroup", unreadable]) == nil)
        }
        for flag in [false, nil] as [Bool?] {
            precondition(VerifiedReturn.layoutID("test", keyboard: flag, selected: true, ascii: true) == nil)
            precondition(VerifiedReturn.layoutID("test", keyboard: true, selected: flag, ascii: true) == nil)
            precondition(VerifiedReturn.layoutID("test", keyboard: true, selected: true, ascii: flag) == nil)
        }
        precondition(VerifiedReturn.layoutID(nil, keyboard: true, selected: true, ascii: true) == nil)
        precondition(VerifiedReturn.layoutID("", keyboard: true, selected: true, ascii: true) == nil)
        precondition(VerifiedReturn.layoutID("ABC", keyboard: true, selected: true, ascii: true) == "ABC")
        precondition(VerifiedReturn.inactivePanel(owned: true, role: "AXDialog", main: false, focused: false, modal: false))
        precondition(!VerifiedReturn.inactivePanel(owned: true, role: "AXStandardWindow", main: false, focused: false, modal: false))
        precondition(!VerifiedReturn.inactivePanel(owned: false, role: "AXDialog", main: false, focused: false, modal: false))
        for unsafe in [true, nil] as [Bool?] {
            precondition(!VerifiedReturn.inactivePanel(owned: true, role: "AXDialog", main: unsafe, focused: false, modal: false))
            precondition(!VerifiedReturn.inactivePanel(owned: true, role: "AXDialog", main: false, focused: unsafe, modal: false))
            precondition(!VerifiedReturn.inactivePanel(owned: true, role: "AXDialog", main: false, focused: false, modal: unsafe))
        }
        precondition(VerifiedReturn.layoutID("mode", keyboard: false, selected: true, ascii: false, inputMode: true) == "mode")
        precondition(VerifiedReturn.layoutID("mode", keyboard: false, selected: false, ascii: false, inputMode: true) == nil)
        precondition(VerifiedReturn.layoutID("mode", keyboard: false, selected: true, ascii: false, inputMode: false) == nil)
        var signals: [Check] = [.focus,.ready,.ready]
        precondition(VerifiedReturn.stableFocus(owner: { true }, read: { signals.removeFirst() }) == .ready)
        precondition(signals.isEmpty)
        for bad in [Check.window,.draft,.activity,.process,.modifiers,.selection,.secure_input] {
            signals = [bad,.ready,.ready]
            precondition(VerifiedReturn.stableFocus(owner: { true }, read: { signals.removeFirst() }) == bad)
            precondition(signals.count == 2)
        }
        signals = [.ready,.focus,.ready]
        precondition(VerifiedReturn.stableFocus(owner: { true }, read: { signals.removeFirst() }) == .focus)
        precondition(VerifiedReturn.stableFocus(owner: { false }, read: { preconditionFailure() }) == .owner)
        var fixture = sample()
        precondition(fixture.validate("") == .ready)
        fixture.active = true
        precondition(fixture.validate("") == .focus)
        fixture.systemFocus = true
        fixture.enabledStatus = 0
        fixture.enabled = true
        precondition(fixture.validate("") == .ready)
        fixture.value = nil
        precondition(fixture.validate(nil) == .ready) // metadata-only diagnostic
        precondition(fixture.validate("") == .draft)
        let variants: [(Check, (inout Evidence) -> Void)] = [
            (.post_access, { $0.access = false }),
            (.process, { $0.processOK = false }),
            (.process, { $0.pid = 0; $0.windowPID = 0; $0.composerPID = 0 }),
            (.process, { $0.windowPID = nil }),
            (.process, { $0.composerPID = 124 }),
            (.window, { $0.windowCount = 0 }),
            (.window, { $0.windowCount = 2 }),
            (.window, { $0.mainWindow = false }),
            (.window, { $0.modal = true }),
            (.window, { $0.modal = nil }),
            (.window, { $0.minimized = true }),
            (.window, { $0.minimized = nil }),
            (.focus, { $0.appFocus = false }),
            (.focus, { $0.active = true; $0.systemFocus = false }),
            (.composer, { $0.textArea = false }),
            (.enabled, { $0.enabledStatus = 0; $0.enabled = false }),
            (.enabled, { $0.enabledStatus = 0; $0.enabled = nil }),
            (.enabled, { $0.enabledStatus = -25205; $0.enabled = false }),
            (.enabled, { $0.enabledStatus = -25204 }),
            (.enabled, { $0.enabledStatus = -25212 }),
            (.enabled, { $0.enabledStatus = -25200; $0.enabled = true }),
            (.writable, { $0.writable = false }),
            (.draft, { $0.count = nil }),
            (.draft, { $0.count = -1 }),
            (.draft, { $0.value = "另一份文本" }),
            (.selection, { $0.selection = nil }),
            (.selection, { $0.selection = 1 }),
            (.input_source, { $0.layout = nil }),
            (.input_source, { $0.layout = "" }),
            (.secure_input, { $0.secureInput = true }),
            (.modifiers, { $0.modifiers = true }),
            (.activity, { $0.idle = false }),
            (.activity, { $0.keyDown = true }),
            (.activity, { $0.buttonDown = true }),
        ]
        for (denial, mutate) in variants {
            for draft in ["", text] {
                var e = sample(draft)
                mutate(&e)
                precondition(e.validate(draft) == denial, "wrong denial for \(denial)")
            }
        }
        precondition(sample(" ").validate("") == .draft)
        precondition(sample("x").validate(nil) == .draft)
        precondition(sample("é").validate("e\u{301}") == .draft)
        precondition(sample("a\u{301}\u{323}").validate("a\u{323}\u{301}") == .draft)
        precondition(sample(text).validate(text) == .ready)

        // Gate is the production transition logic. Its effect closures below
        // only count permitted actions. No keyboard events are created.
        var writes = 0, presses = 0
        func advance(_ gate: inout Gate, _ step: Step, _ e: Evidence, owner: () -> Bool = { true },
                     accepted: Bool = true) -> Check {
            gate.perform(step, owner: owner, inspect: { e }) {
                switch step {
                case .write: writes += 1
                case .press: presses += 1
                default: preconditionFailure("read-only step tried to mutate")
                }
                return accepted
            }
        }
        func staged() -> Gate {
            var gate = Gate(enabled: true)
            precondition(advance(&gate, .prepare, sample()) == .ready)
            precondition(advance(&gate, .write(text), sample()) == .ready)
            precondition(advance(&gate, .verify(text), sample(text)) == .ready)
            return gate
        }
        var disabled = Gate()
        precondition(advance(&disabled, .prepare, sample()) == .disabled)
        var denied = Gate(enabled: true)
        precondition(denied.perform(.prepare, owner: { false }, inspect: { preconditionFailure() },
                                    effect: { preconditionFailure() }) == .owner)
        var skipped = Gate(enabled: true)
        precondition(advance(&skipped, .press(text), sample(text)) == .sequence)
        var draft = Gate(enabled: true)
        precondition(advance(&draft, .prepare, sample()) == .ready)
        precondition(advance(&draft, .write(text), sample("已有草稿")) == .draft)
        var empty = Gate(enabled: true)
        precondition(advance(&empty, .prepare, sample()) == .ready)
        precondition(advance(&empty, .write(" \n"), sample()) == .draft)
        precondition(writes == 0 && presses == 0)
        var failed = Gate(enabled: true)
        precondition(advance(&failed, .prepare, sample()) == .ready)
        precondition(advance(&failed, .write(text), sample(), accepted: false) == .write_failed)
        precondition(advance(&failed, .press(text), sample(text)) == .sequence)
        var edited = staged()
        precondition(advance(&edited, .press("修改"), sample("修改")) == .sequence)
        var changedPID = staged()
        var replacement = sample(text)
        replacement.pid = 124; replacement.windowPID = 124; replacement.composerPID = 124
        precondition(advance(&changedPID, .press(text), replacement) == .process)
        var wrongOrder = Gate(enabled: true)
        precondition(advance(&wrongOrder, .prepare, sample()) == .ready)
        precondition(advance(&wrongOrder, .write(text), sample()) == .ready)
        precondition(advance(&wrongOrder, .press(text), sample(text)) == .sequence)
        var changed = staged()
        var alternate = sample(text)
        alternate.layout = "another"
        precondition(advance(&changed, .press(text), alternate) == .input_source)
        var foreground = staged()
        var active = sample(text)
        active.active = true; active.systemFocus = true
        precondition(advance(&foreground, .press(text), active) == .focus)
        var revoked = staged()
        var checks = 0
        precondition(advance(&revoked, .press(text), sample(text), owner: { checks += 1; return checks == 1 }) == .owner)
        precondition(advance(&revoked, .press(text), sample(text)) == .sequence)
        for (reason, mutate) in variants {
            var gate = staged()
            var e = sample(text)
            mutate(&e)
            precondition(advance(&gate, .press(text), e) == reason)
            precondition(advance(&gate, .press(text), sample(text)) == .sequence)
        }
        precondition(presses == 0)
        var valid = staged()
        precondition(advance(&valid, .press(text), sample(text)) == .posted)
        precondition(advance(&valid, .press(text), sample(text)) == .sequence)
        precondition(presses == 1)
        var rejected = staged()
        precondition(advance(&rejected, .press(text), sample(text), accepted: false) == .event_unavailable)
        precondition(advance(&rejected, .press(text), sample(text)) == .sequence)
        precondition(presses == 2)
        print("verified return guard checks passed")
    }
}
