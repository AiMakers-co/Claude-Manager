import AppKit

// MARK: - Notch panel window
//
// Borderless, non-activating NSPanel that floats above the menu bar on every
// Space. Clicking it must NOT activate this app or steal focus from the
// frontmost one — hence `.nonactivatingPanel` plus `canBecomeMain = false`.
//
// Clean-room, built on documented AppKit behaviour only. The supported
// approach only (`.mainMenu + 3` + `.fullScreenAuxiliary` + `.canJoinAllSpaces`);
// no private CGSSpace/SkyLight tricks.

final class NotchWindow: NSPanel {

    weak var controller: NotchController?

    init(contentRect: CGRect) {
        super.init(contentRect: contentRect,
                   styleMask: [.borderless, .nonactivatingPanel],
                   backing: .buffered,
                   defer: false)

        isFloatingPanel = true
        becomesKeyOnlyIfNeeded = true
        // One notch above the menu bar so it renders over it.
        level = NSWindow.Level(rawValue: NSWindow.Level.mainMenu.rawValue + 3)
        // NO .fullScreenAuxiliary — that flag opts the window INTO fullscreen
        // spaces, which is exactly the robot-over-movie bug (Mark, 2026-07-23,
        // third strike). Without it macOS itself keeps this window off every
        // fullscreen space; the evaluateFullscreen scan remains as backup only.
        collectionBehavior = [.stationary, .canJoinAllSpaces, .ignoresCycle]

        isOpaque = false
        backgroundColor = .clear
        hasShadow = false                 // shadow is drawn in SwiftUI on the panel
        isMovable = false
        isMovableByWindowBackground = false
        isExcludedFromWindowsMenu = true
        acceptsMouseMovedEvents = true
        isReleasedWhenClosed = false
        titleVisibility = .hidden
        titlebarAppearsTransparent = true
        hidesOnDeactivate = false
    }

    // May become key (so Return/D/Esc reach the expanded card) but never main, so
    // the owning app is never activated by a click on the notch. As a
    // `.nonactivatingPanel` it can hold keyboard focus without activating the app.
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    // Become key ONLY on a click inside the expanded panel — never on hover, and
    // never while collapsed (a peek must not steal keys from Mark's editor). This
    // is the single place makeKey is triggered; keyDown routing below only fires
    // while key, so keyboard handling is inert until the user clicks the panel.
    override func sendEvent(_ event: NSEvent) {
        if event.type == .leftMouseDown,
           !isKeyWindow,
           controller?.isExpanded == true,
           let pv = contentView,
           // Only a click that actually lands inside the interactive panel takes
           // key. sendEvent runs before hitTest routing, so a click on the
           // shadow/margin ring (delivered to this window but then swallowed by
           // PunchThroughView.hitTest) must NOT steal focus from Mark's editor.
           // pv is the flipped PunchThroughView, so this matches expandedRect.
           controller?.geometry?.expandedRect.contains(pv.convert(event.locationInWindow, from: nil)) == true {
            makeKey()
            // The user clicked inside the island — it's no longer a transient
            // hover-open, so hover-out must not auto-close it anymore.
            controller?.panelEngaged()
        }
        super.sendEvent(event)
    }

    // Route Return/D/Esc to the controller while the panel is key. Anything not
    // consumed falls back to default handling (e.g. beep) — but by construction we
    // only reach here when key, i.e. after an explicit click.
    override func keyDown(with event: NSEvent) {
        if controller?.handleKeyDown(event) == true { return }
        super.keyDown(with: event)
    }

    // Hand keyboard focus back when the panel collapses so the frontmost app
    // regains keys immediately rather than when the user next clicks away.
    func relinquishKey() {
        guard isKeyWindow else { return }
        resignKey()
        // Ordering ourselves back to the same level without key lets the OS route
        // subsequent key events to the previously active app.
        orderFrontRegardless()
    }

    // The overlay must not be minimizable.
    override func miniaturize(_ sender: Any?) {}
    override func performMiniaturize(_ sender: Any?) {}
}

// MARK: - Punch-through container
//
// Fills the fixed panel and hosts the SwiftUI content. Everything outside the
// currently active interactive rect returns nil from hitTest so clicks fall
// straight through to whatever app is below. Flipped so its coordinate origin
// is top-left, matching NotchGeometry's rects.

final class PunchThroughView: NSView {

    /// The only region that accepts clicks/hover, in this view's (flipped) space.
    var interactiveRect: CGRect = .zero
    /// Forwarded hover callbacks; the controller owns the state machine.
    weak var controller: NotchController?

    override var isFlipped: Bool { true }

    override func hitTest(_ point: NSPoint) -> NSView? {
        // `point` arrives in the superview's coordinate system.
        let local = convert(point, from: superview)
        guard interactiveRect.contains(local) else { return nil } // click-through
        return super.hitTest(point)
    }

    override func mouseEntered(with event: NSEvent) { controller?.hoverBegan() }
    override func mouseExited(with event: NSEvent)  { controller?.hoverEnded() }

    // MARK: Right-click context menu (fast path to the island's duties)
    //
    // Mark's rule: the notch is the only surface, so the old menu-bar menu's
    // essentials (Open Dashboard / Start at Login / Quit) hang off a right-click
    // on the pill. Only fires when the click actually lands on the visible pill
    // (inside interactiveRect) — a right-click on empty notch space punches
    // through like any other click.
    override func rightMouseDown(with event: NSEvent) {
        let local = convert(event.locationInWindow, from: nil)
        guard interactiveRect.contains(local) else { super.rightMouseDown(with: event); return }

        let menu = NSMenu()
        menu.autoenablesItems = false

        let dash = NSMenuItem(title: "Open Dashboard", action: #selector(ctxOpenDashboard), keyEquivalent: "")
        dash.target = self
        menu.addItem(dash)

        // Re-read the login-item state so the checkmark reflects changes made in
        // System Settings › General › Login Items since launch (cheap SMAppService
        // status query), not just the value cached at app start / last in-app toggle.
        AppState.shared.refreshStartAtLogin()
        let login = NSMenuItem(title: "Start at Login", action: #selector(ctxToggleStartAtLogin), keyEquivalent: "")
        login.target = self
        login.state = AppState.shared.startAtLogin ? .on : .off
        menu.addItem(login)

        menu.addItem(.separator())

        let quit = NSMenuItem(title: "Quit AI Ops", action: #selector(ctxQuit), keyEquivalent: "q")
        quit.target = self
        menu.addItem(quit)

        NSMenu.popUpContextMenu(menu, with: event, for: self)
    }

    @objc private func ctxOpenDashboard() {
        if let url = URL(string: Config.base) { NSWorkspace.shared.open(url) }
    }
    @objc private func ctxToggleStartAtLogin() {
        AppState.shared.setStartAtLogin(!AppState.shared.startAtLogin)
    }
    @objc private func ctxQuit() {
        NSApplication.shared.terminate(nil)
    }
}
