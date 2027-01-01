import AppKit
import ApplicationServices
import Carbon.HIToolbox

// One instance per explicitly approved send. The caller owns identity, tail,
// deadline and post-send bubble verification. No activation or focus changes.
final class VerifiedReturn {
    enum Check: String {
        case ready, posted, disabled, owner, process, window, focus, composer, enabled, writable
        case draft, selection, input_source, secure_input, modifiers, activity, post_access
        case sequence, write_failed, event_unavailable
    }

    struct Evidence {
        var access, processOK: Bool
        var pid: pid_t
        var windowPID, composerPID: pid_t?
        var windowCount: Int
        var mainWindow: Bool
        var modal, minimized: Bool?
        var appFocus, active, systemFocus, textArea: Bool
        var enabledStatus: Int32
        var enabled: Bool?
        var writable: Bool
        var count, selection: Int?
        var value, layout: String?
        var secureInput, modifiers, idle, keyDown, buttonDown: Bool

        func validate(_ expected: String?) -> Check {
            guard access else { return .post_access }
            guard processOK, pid > 0, pid == windowPID, pid == composerPID else { return .process }
            guard windowCount == 1, mainWindow, modal == false, minimized == false else { return .window }
            guard appFocus, !active || systemFocus else { return .focus }
            guard textArea else { return .composer }
            // Only AXError.attributeUnsupported permits the missing attribute.
            // AXError.noValue, failed IPC, false or a malformed boolean all deny.
            guard (enabledStatus == AXError.success.rawValue && enabled == true) ||
                (enabledStatus == AXError.attributeUnsupported.rawValue && enabled == nil)
            else { return .enabled }
            guard writable else { return .writable }
            guard count == (expected?.utf16.count ?? 0) else { return .draft }
            if let expected {
                guard let value, value.utf8.elementsEqual(expected.utf8) else { return .draft }
            }
            guard selection == 0 else { return .selection }
            guard let layout, !layout.isEmpty else { return .input_source }
            guard !secureInput else { return .secure_input }
            guard !modifiers else { return .modifiers }
            guard idle, !keyDown, !buttonDown else { return .activity }
            return .ready
        }
    }

    enum Step {
        case prepare, write(String), verify(String), press(String)
    }

    struct Gate {
        private enum Phase { case disabled, initial, prepared, written, verified, spent }
        private var phase: Phase
        private var approved = ""
        private var initial: (pid: pid_t, active: Bool, layout: String?)?
        init(enabled: Bool = false) { phase = enabled ? .initial : .disabled }

        mutating func perform(_ step: Step, owner: () -> Bool, inspect: () -> Evidence,
                              effect: () -> Bool) -> Check {
            let from = phase
            phase = .spent // Every failure, including a failed post, is terminal.
            let expected: String
            switch (from, step) {
            case (.disabled, _): return .disabled
            case (.initial, .prepare): expected = ""
            case (.prepared, .write(let text)):
                guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                      !text.utf8.contains(0) else { return .draft }
                expected = ""
                approved = text
            case (.written, .verify(let text)), (.verified, .press(let text)):
                guard approved.utf8.elementsEqual(text.utf8) else { return .sequence }
                expected = text
            default: return .sequence
            }
            guard owner() else { return .owner }
            let e = inspect()
            let check = e.validate(expected)
            guard check == .ready else { return check }
            if let initial {
                guard e.pid == initial.pid else { return .process }
                guard e.active == initial.active else { return .focus }
                guard e.layout == initial.layout else { return .input_source }
            }
            guard owner() else { return .owner }
            switch step {
            case .prepare:
                initial = (e.pid, e.active, e.layout)
                phase = .prepared
            case .write:
                guard effect() else { return .write_failed }
                phase = .written
            case .verify: phase = .verified
            case .press: return effect() ? .posted : .event_unavailable
            }
            return .ready
        }
    }

    private let app: NSRunningApplication
    private let window: AXUIElement
    let composer: AXUIElement
    private let started = ProcessInfo.processInfo.systemUptime
    private var gate: Gate
    private var busy = false
    private(set) var check: Check = .disabled

    init?(enabled: Bool = false, app: NSRunningApplication, window: AXUIElement, composer: AXUIElement) {
        guard enabled, Thread.isMainThread else { return nil }
        self.app = app
        self.window = window
        self.composer = composer
        gate = Gate(enabled: enabled)
    }

    private static let inputEvents: [CGEventType] = [
        .keyDown, .keyUp, .flagsChanged, .mouseMoved, .scrollWheel, .tabletPointer, .tabletProximity,
        .leftMouseDown, .leftMouseUp, .leftMouseDragged, .rightMouseDown, .rightMouseUp, .rightMouseDragged,
        .otherMouseDown, .otherMouseUp, .otherMouseDragged,
    ]

    // A real approval click is recent input too. Allow one short pause after
    // a release in a different app. Never wait out later activity or a change
    // of foreground application. This probe cannot authorize any UI action.
    static func approvalIdle(target: pid_t, sample: () -> (pid_t, Double, Double),
                             wait: (Double) -> Void) -> Bool {
        let start = ProcessInfo.processInfo.systemUptime
        let (foreground, age, release) = sample()
        guard target > 0, foreground > 0, age.isFinite, age >= 0 else { return false }
        if age > 1.5 { return true }
        guard foreground != target, release.isFinite, release >= 0,
              abs(release - age) < 0.01 else { return false }
        wait(1.55 - age)
        let (current, after, _) = sample()
        let elapsed = ProcessInfo.processInfo.systemUptime - start
        return current == foreground && after.isFinite && after > elapsed && after >= 1.54 &&
            after >= age + elapsed - 0.01
    }

    static func approvalIdle(target: pid_t) -> Bool {
        approvalIdle(target: target, sample: {
            let foreground = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
            let ages = inputEvents.map {
                CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: $0)
            }
            guard ages.allSatisfy({ $0.isFinite && $0 >= 0 }) else { return (0, 0, 0) }
            let release = min(CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: .keyUp),
                              CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: .leftMouseUp))
            return (foreground, ages.min() ?? 0, release)
        }, wait: { Thread.sleep(forTimeInterval: $0) })
    }

    // Loading an AX client can briefly yield a stale application focus.
    // Resolve it before starting the single-use transaction. Require two
    // consecutive positive observations and never retry any write or post.
    static func stableFocus(owner: () -> Bool, read: () -> Check) -> Check {
        guard owner() else { return .owner }
        let initial = read()
        guard initial == .ready || initial == .focus else { return initial }
        for _ in 0..<(initial == .ready ? 1 : 2) {
            usleep(40_000)
            guard owner() else { return .owner }
            let check = read()
            if check != .ready { return check }
        }
        return owner() ? .ready : .owner
    }

    // Safe to expose the enum only. No field value is requested here and
    // the diagnostic cannot create or advance a send gate.
    static func diagnostic(app: NSRunningApplication, window: AXUIElement, composer: AXUIElement?,
                           owner: () -> Bool) -> Check {
        guard Thread.isMainThread, owner() else { return .owner }
        guard let composer else { return .composer }
        let started = ProcessInfo.processInfo.systemUptime
        return stableFocus(owner: owner) {
            inspect(app, window, composer, started: started, readValue: false).validate(nil)
        }
    }

    func ready(_ expected: String, owner: () -> Bool) -> Bool {
        if expected.isEmpty {
            let before = Self.diagnostic(app: app, window: window, composer: composer, owner: owner)
            guard before == .ready else { check = before; gate = Gate(); return false }
        }
        return run(expected.isEmpty ? .prepare : .verify(expected), owner: owner) { false } == .ready
    }

    func write(_ text: String, owner: () -> Bool) -> Bool {
        run(.write(text), owner: owner) {
            AXUIElementSetAttributeValue(composer, kAXValueAttribute as CFString, text as CFString) == .success
        } == .ready
    }

    func press(_ text: String, owner: () -> Bool) -> Bool {
        // Allocate both halves before the final owner check. A successful
        // post is not a receipt. Never repeat it or change dispatch methods.
        let pid = app.processIdentifier
        guard Thread.isMainThread, pid > 0, let source = CGEventSource(stateID: .privateState),
              let down = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(kVK_Return), keyDown: true),
              let up = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(kVK_Return), keyDown: false)
        else {
            gate = Gate()
            check = .event_unavailable
            return false
        }
        down.flags = []
        up.flags = []
        return run(.press(text), owner: owner) {
            down.postToPid(pid)
            up.postToPid(pid)
            return true
        } == .posted
    }

    private func run(_ step: Step, owner: () -> Bool, effect: () -> Bool) -> Check {
        guard Thread.isMainThread, !busy else { return .sequence }
        busy = true
        defer { busy = false }
        let result = gate.perform(step, owner: owner, inspect: { [app, window, composer, started] in
            Self.inspect(app, window, composer, started: started, readValue: true)
        }, effect: effect)
        check = result
        return result
    }

    private static func attr(_ item: AXUIElement, _ key: String) -> CFTypeRef? {
        var value: CFTypeRef?
        return AXUIElementCopyAttributeValue(item, key as CFString, &value) == .success ? value : nil
    }

    private static func flag(_ raw: CFTypeRef?) -> Bool? {
        guard let raw, CFGetTypeID(raw) == CFBooleanGetTypeID() else { return nil }
        return raw as? Bool
    }

    private static func same(_ item: AXUIElement, _ key: String, _ expected: AXUIElement) -> Bool {
        guard let raw = attr(item, key), CFGetTypeID(raw) == AXUIElementGetTypeID() else { return false }
        return CFEqual(raw, expected)
    }

    private static func pid(_ item: AXUIElement) -> pid_t? {
        var result: pid_t = 0
        return AXUIElementGetPid(item, &result) == .success ? result : nil
    }

    private static func selectionLength(_ field: AXUIElement, _ count: Int?) -> Int? {
        guard let count, let raw = attr(field, kAXSelectedTextRangeAttribute),
              CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
        let value = raw as! AXValue
        var range = CFRange()
        guard AXValueGetType(value) == .cfRange, AXValueGetValue(value, .cfRange, &range),
              range.location >= 0, range.location <= count else { return nil }
        return range.length
    }

    // The entire body is set through AX, never typed. An installed input mode
    // may remain selected, but must stay unchanged through all four checks.
    static func layoutID(_ id: String?, keyboard: Bool?, selected: Bool?, ascii: Bool?, inputMode: Bool = false) -> String? {
        guard let id, !id.isEmpty, selected == true,
              (keyboard == true && ascii == true) || (keyboard == false && inputMode) else { return nil }
        return id
    }

    static func inactivePanel(owned: Bool, role: String?, main: Bool?, focused: Bool?, modal: Bool?) -> Bool {
        owned && role == "AXDialog" && main == false && focused == false && modal == false
    }

    // A verified composer must have a populated window tree. Missing roles
    // cannot prove that a newly opened sheet is absent.
    static func hasSheet(_ childRoles: [String?]?) -> Bool? {
        guard let childRoles, !childRoles.isEmpty else { return nil }
        if childRoles.contains("AXSheet") { return true }
        for role in childRoles {
            guard let role, role != "AXUnknown", !role.isEmpty,
                  role == role.trimmingCharacters(in: .whitespacesAndNewlines) else { return nil }
        }
        return false
    }

    private static func keyboard() -> (layout: String?, keyboard: Bool?, selected: Bool?, ascii: Bool?) {
        guard let source = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue() else { return (nil, nil, nil, nil) }
        func property(_ key: CFString) -> CFTypeRef? {
            guard let raw = TISGetInputSourceProperty(source, key) else { return nil }
            return Unmanaged<CFTypeRef>.fromOpaque(raw).takeUnretainedValue()
        }
        let type = property(kTISPropertyInputSourceType) as? String
        let direct = type.map { $0 == kTISTypeKeyboardLayout as String }
        let selected = flag(property(kTISPropertyInputSourceIsSelected))
        let ascii = flag(property(kTISPropertyInputSourceIsASCIICapable))
        let layout = layoutID(property(kTISPropertyInputSourceID) as? String,
                              keyboard: direct, selected: selected, ascii: ascii,
                              inputMode: type == kTISTypeKeyboardInputMode as String)
        return (layout, direct, selected, ascii)
    }

    private static func inspect(_ app: NSRunningApplication, _ window: AXUIElement, _ field: AXUIElement,
                                started: TimeInterval, readValue: Bool) -> Evidence {
        let process = app.processIdentifier
        let ids = ["com.tencent.WeWorkMac", "com.tencent.WeComMac", "com.tencent.WeWorkMac.en"]
        let candidates = NSWorkspace.shared.runningApplications.filter {
            ids.contains($0.bundleIdentifier ?? "") && !$0.isTerminated
        }
        let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let active = app.isActive
        let processOK = candidates.count == 1 && candidates.first?.processIdentifier == process &&
            app.launchDate != nil && candidates.first?.launchDate == app.launchDate &&
            app.bundleIdentifier == candidates.first?.bundleIdentifier && !app.isTerminated &&
            !app.isHidden && app.isFinishedLaunching && front != nil && active == (front == process)
        let application = AXUIElementCreateApplication(process)
        let windows = attr(application, kAXWindowsAttribute) as? [AXUIElement] ?? []
        let title = (attr(window, kAXTitleAttribute) as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        // WeCom can retain a non-modal AXDialog even after preferences close.
        // Never ignore a second chat window, a sheet, or a focused dialog.
        let relevant = windows.filter { other in
            CFEqual(other, window) || !inactivePanel(owned: pid(other) == process,
              role: attr(other, kAXSubroleAttribute) as? String, main: flag(attr(other,kAXMainAttribute)),
              focused: flag(attr(other,kAXFocusedAttribute)), modal: flag(attr(other,kAXModalAttribute)))
        }
        let children = attr(window, kAXChildrenAttribute) as? [AXUIElement]
        let sheetFree = hasSheet(children?.map { attr($0, kAXRoleAttribute) as? String }) == false
        let main = relevant.count == 1 && CFEqual(relevant[0], window) && sheetFree &&
            ["企业微信", "wecom", "wework"].contains(title?.lowercased() ?? "") &&
            attr(window, kAXRoleAttribute) as? String == kAXWindowRole &&
            attr(window, kAXSubroleAttribute) as? String == kAXStandardWindowSubrole &&
            same(application, kAXMainWindowAttribute, window) &&
            same(field, kAXWindowAttribute, window) && same(field, kAXTopLevelUIElementAttribute, window)
        let menuClear: Bool
        if let menu = attr(application, kAXMenuBarAttribute), CFGetTypeID(menu) == AXUIElementGetTypeID() {
            menuClear = flag(attr(menu as! AXUIElement, kAXFocusedAttribute)) == false
        } else { menuClear = false }
        // AXFrontmost can report true on an inactive but AX-focused application.
        // Use the owning application's focused window and element, and require
        // system focus as well when NSWorkspace identifies it as foreground.
        let localFocus = menuClear && same(application, kAXFocusedWindowAttribute, window) &&
            same(application, kAXFocusedUIElementAttribute, field) &&
            flag(attr(field, kAXFocusedAttribute)) == true && flag(attr(window, kAXMainAttribute)) == true
        let system = AXUIElementCreateSystemWide()
        let systemFocus = active && same(system, kAXFocusedApplicationAttribute, application) &&
            same(system, kAXFocusedUIElementAttribute, field)
        var enabled: CFTypeRef?
        let enabledStatus = AXUIElementCopyAttributeValue(field, kAXEnabledAttribute as CFString, &enabled)
        var settable: DarwinBoolean = false
        let writable = AXUIElementIsAttributeSettable(field, kAXValueAttribute as CFString, &settable) == .success &&
            settable.boolValue
        let count = attr(field, kAXNumberOfCharactersAttribute) as? Int
        let area = attr(field, kAXRoleAttribute) as? String == kAXTextAreaRole
        let windowPID = pid(window), composerPID = pid(field)
        let inspectText = readValue && processOK && main && localFocus && (!active || systemFocus) &&
            area && writable && windowPID == process && composerPID == process
        let value = inspectText ? attr(field, kAXValueAttribute) as? String : nil
        let layout = keyboard().layout
        let states: [CGEventSourceStateID] = [.hidSystemState, .combinedSessionState]
        let flags: CGEventFlags = [.maskShift, .maskControl, .maskCommand, .maskAlternate, .maskAlphaShift,
                                   .maskSecondaryFn, .maskHelp, .maskNumericPad]
        let modified = states.contains { !CGEventSource.flagsState($0).intersection(flags).isEmpty }
        // The idle/flags checks below cover other keys without sampling what
        // the user types. A held Return is an independent double-send hazard.
        let keyDown = states.contains { state in
            [kVK_Return, kVK_ANSI_KeypadEnter].contains { CGEventSource.keyState(state, key: CGKeyCode($0)) }
        }
        let buttons: [CGMouseButton] = [.left, .center, .right]
        let buttonDown = NSEvent.pressedMouseButtons != 0 || states.contains { state in
            buttons.contains { CGEventSource.buttonState(state, button: $0) }
        }
        let elapsed = ProcessInfo.processInfo.systemUptime - started
        let idle = inputEvents.allSatisfy {
            CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: $0) > elapsed + 1.5
        }
        return Evidence(access: AXIsProcessTrusted() && CGPreflightPostEventAccess(),
                        processOK: processOK, pid: process, windowPID: windowPID, composerPID: composerPID,
                        windowCount: relevant.count, mainWindow: main, modal: flag(attr(window, kAXModalAttribute)),
                        minimized: flag(attr(window, kAXMinimizedAttribute)), appFocus: localFocus,
                        active: active, systemFocus: systemFocus, textArea: area,
                        enabledStatus: enabledStatus.rawValue, enabled: enabled == nil ? nil : (flag(enabled) ?? false),
                        writable: writable,
                        count: count, selection: selectionLength(field, count), value: value, layout: layout,
                        secureInput: IsSecureEventInputEnabled(), modifiers: modified,
                        idle: idle, keyDown: keyDown, buttonDown: buttonDown)
    }
}

extension VerifiedReturn {
    static func safeRole(_ raw: String?) -> String? {
        guard let raw else { return nil }
        switch raw {
        case "AXWindow", "AXStandardWindow", "AXDialog", "AXSystemDialog", "AXFloatingWindow",
             "AXSheet", "AXPopover", "AXMenu", "AXMenuItem", "AXMenuBar", "AXApplication",
             "AXTextArea", "AXTextField", "AXGroup", "AXScrollArea", "AXTable", "AXRow",
             "AXUnknown", "AXButton", "AXList", "AXSearchField", "AXSecureTextField":
            return raw
        default: return "other"
        }
    }

    // Read-only diagnostics. Never export raw AX strings, process identifiers,
    // selection offsets or the user's keyboard identifier. Null means unknown.
    static func summary(app: NSRunningApplication, window: AXUIElement,
                        composer: AXUIElement?) -> [String: Any] {
        guard Thread.isMainThread else { return ["check": Check.owner.rawValue] }
        let process = app.processIdentifier
        let application = AXUIElementCreateApplication(process)
        let windows = attr(application, kAXWindowsAttribute) as? [AXUIElement]
        func json<T>(_ value: T?) -> Any {
            if let value { return value }
            return NSNull()
        }
        func element(_ item: AXUIElement?, _ key: String) -> AXUIElement? {
            guard let item, let raw = attr(item, key), CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
            return (raw as! AXUIElement)
        }
        func role(_ item: AXUIElement?, _ key: String = kAXRoleAttribute) -> String? {
            item.flatMap { safeRole(attr($0, key) as? String) }
        }
        func matches(_ item: AXUIElement?, _ target: AXUIElement?) -> Bool? {
            guard let item, let target else { return nil }
            return CFEqual(item, target)
        }
        let title = (attr(window, kAXTitleAttribute) as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let focus = element(application, kAXFocusedUIElementAttribute)
        let system = app.isActive ? AXUIElementCreateSystemWide() : nil
        let keyboard = keyboard()
        let observed = composer.map { inspect(app, window, $0, started: ProcessInfo.processInfo.systemUptime, readValue: false) }
        let menu = element(application, kAXMenuBarAttribute)
        let children = attr(window, kAXChildrenAttribute) as? [AXUIElement]
        var result: [String: Any] = [
            "check": observed?.validate(nil).rawValue ?? Check.composer.rawValue,
            "process_ok": json(observed?.processOK),
            "app_active": app.isActive, "app_hidden": app.isHidden,
            "ax_frontmost": json(flag(attr(application, kAXFrontmostAttribute))),
            "window_count": json(windows?.count),
            "window_in_list": json(windows?.contains { CFEqual($0, window) }),
            "window_role": json(role(window)), "window_subrole": json(role(window, kAXSubroleAttribute)),
            "window_title_match": json(title.map { ["企业微信", "wecom", "wework"].contains($0.lowercased()) }),
            "window_pid_match": json(pid(window).map { $0 == process }),
            "window_parent_role": json(role(element(window, kAXParentAttribute))),
            "window_parent_app": json(matches(element(window, kAXParentAttribute), application)),
            "window_main": json(flag(attr(window, kAXMainAttribute))),
            "window_focused": json(flag(attr(window, kAXFocusedAttribute))),
            "window_visible": json(flag(attr(window, "AXVisible"))),
            "window_modal": json(flag(attr(window, kAXModalAttribute))),
            "window_minimized": json(flag(attr(window, kAXMinimizedAttribute))),
            "window_has_sheet": json(hasSheet(children?.map { attr($0, kAXRoleAttribute) as? String })),
            "app_main_window_match": json(matches(element(application, kAXMainWindowAttribute), window)),
            "app_focused_window_match": json(matches(element(application, kAXFocusedWindowAttribute), window)),
            "app_focused_role": json(role(focus)),
            "app_focus_match": json(matches(focus, composer)),
            "app_menu_role": json(role(menu)), "app_menu_focused": json(menu.flatMap { flag(attr($0, kAXFocusedAttribute)) }),
            "system_app_match": json(matches(element(system, kAXFocusedApplicationAttribute), application)),
            "system_focus_match": json(matches(element(system, kAXFocusedUIElementAttribute), composer)),
        ]
        result["composer_present"] = composer != nil
        result["composer_role"] = json(role(composer))
        result["composer_subrole"] = json(role(composer, kAXSubroleAttribute))
        result["composer_parent_role"] = json(role(element(composer, kAXParentAttribute)))
        result["composer_window_match"] = json(matches(element(composer, kAXWindowAttribute), window))
        result["composer_top_level_match"] = json(matches(element(composer, kAXTopLevelUIElementAttribute), window))
        result["composer_pid_match"] = json(composer.flatMap(pid).map { $0 == process })
        result["composer_focused"] = json(composer.flatMap { flag(attr($0, kAXFocusedAttribute)) })
        result["other_windows"] = windows?.filter { !CFEqual($0, window) }.prefix(5).map { other -> [String: Any] in
            ["role": json(role(other)), "subrole": json(role(other, kAXSubroleAttribute)),
             "own": json(pid(other).map { $0 == process }),
             "empty_title": json((attr(other, kAXTitleAttribute) as? String)?.isEmpty),
             "main": json(flag(attr(other, kAXMainAttribute))),
             "focused": json(flag(attr(other, kAXFocusedAttribute))),
             "modal": json(flag(attr(other, kAXModalAttribute))),
             "minimized": json(flag(attr(other, kAXMinimizedAttribute))),
             "children": json((attr(other, kAXChildrenAttribute) as? [AXUIElement])?.count)]
        }
        result["composer_visible"] = json(composer.flatMap { flag(attr($0, "AXVisible")) })
        result["enabled_status"] = json(observed?.enabledStatus)
        result["enabled"] = json(observed?.enabled)
        result["writable"] = json(observed?.writable)
        result["empty"] = json(observed?.count.map { $0 == 0 })
        result["selection_empty"] = json(observed?.selection.map { $0 == 0 })
        result["keyboard_layout"] = json(keyboard.keyboard)
        result["keyboard_selected"] = json(keyboard.selected)
        result["keyboard_ascii"] = json(keyboard.ascii)
        result["secure_input"] = IsSecureEventInputEnabled()
        result["modifiers"] = json(observed?.modifiers)
        result["key_down"] = json(observed?.keyDown)
        result["hid_return_down"] = CGEventSource.keyState(.hidSystemState, key: CGKeyCode(kVK_Return))
        result["button_down"] = json(observed?.buttonDown)
        result["idle"] = json(observed?.idle)
        result["post_access"] = CGPreflightPostEventAccess()
        result["accessibility"] = AXIsProcessTrusted()
        return result
    }
}
