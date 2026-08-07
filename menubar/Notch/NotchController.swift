import AppKit
import SwiftUI
import Combine

// MARK: - Notch controller
//
// Owns the panel's lifecycle and the hover / expand / pin / click-outside state
// machine. The SwiftUI views observe this object for `isExpanded` / `isPinned`
// / `isHovered` and read data straight off AppState.
//
// Clean-room state machine, written from scratch: a real hover-exit debounce,
// hover shows the bulge while sustained hover expands, and a single source of
// truth for layout in NotchGeometry. Escape/click-outside are handled with
// event monitors rather than forcing key status while collapsed.

/// What the expanded island's content column is showing. `.activity` is the
/// conversation view; `.usage` is the usage-detail sub-view (ring / usage bar
/// tap); `.settings` is the gear sub-view — which also hosts the extra data
/// (multi-account switching, recents, automations).
enum PanelMode { case activity, usage, settings, help }

@MainActor
final class NotchController: ObservableObject {

    // Observed by the SwiftUI layer.
    @Published var isExpanded = false
    @Published var isPinned = false
    @Published var isHovered = false
    /// Expanded content sub-view (activity / usage detail / gear settings).
    @Published var panelMode: PanelMode = .activity
    /// The session whose conversation the activity view shows. nil = auto
    /// (top pending, else most recent).
    @Published var selectedSessionId: String? = nil
    /// Whether the collapsed pill is currently on screen. At idle in `.auto` /
    /// `.attentionOnly` this is false and the root view renders NOTHING beyond the
    /// hardware notch — the tracking area stays armed so a pointer-enter can flip
    /// it true. `.always` keeps it true for the process lifetime.
    @Published var isRevealed = false
    /// Bumped on an auto-pop so the SwiftUI layer can fire a one-shot bounce.
    @Published private(set) var bounceToken = 0
    /// True during the 2s green done-flash window. Lets the collapsed pill play the
    /// pulse even when it was HIDDEN at the moment the flash fired — in that case
    /// the pill mounts fresh, so `.onChange(of: doneFlashToken)` never sees an edge
    /// (its initial @State already equals the bumped token). The pill reads this on
    /// `.onAppear` to flash on mount.
    @Published private(set) var doneFlashActive = false
    @Published private(set) var geometry: NotchGeometry?

    private var settings: NotchSettings { NotchSettings.shared }

    // Timings (spec §3/§4; improvement §7.3).
    private let hoverExitDebounce: Duration = .milliseconds(120)
    /// Grace after the exit debounce before a hover-revealed pill folds back to
    /// nothing (spec §3: "exit debounce + ~1s grace").
    private let hideGrace: Duration = .milliseconds(1000)
    /// How long after the last pending clears before an auto-popped notch folds
    /// back (only if the pointer isn't inside).
    private let autoCollapseDelay: Duration = .milliseconds(1500)
    /// How long the green done-flash pill stays on screen before hiding.
    private let doneFlashHold: Duration = .seconds(2)

    private var window: NotchWindow?
    private var punchView: PunchThroughView?
    private var trackingArea: NSTrackingArea?

    private var hideTask: Task<Void, Never>?
    private var autoCollapseTask: Task<Void, Never>?
    private var doneFlashTask: Task<Void, Never>?

    private var clickMonitorGlobal: Any?
    private var clickMonitorLocal: Any?
    private var screenObserver: NSObjectProtocol?
    private var errorObserver: AnyCancellable?
    /// Edge tracker so error-reveal only acts on the transition, not on every
    /// AppState publish (usage refreshes etc.).

    /// The live store, wired at install so the controller can drive auto-pop and
    /// route keyboard shortcuts to the top pending prompt.
    private(set) var live: LiveStore?
    /// True while the notch was opened BY an auto-pop (not by the user), so it may
    /// auto-collapse when the prompt clears. A user hover/click clears this.
    private var autoExpanded = false

    // MARK: Lifecycle

    /// Register for screen changes, wire the live store's pending hooks, and build
    /// the window on the target screen. Safe to call with no screens: the observer
    /// is installed first, so if the app launches with every display
    /// asleep/disconnected the notch appears the moment a screen arrives.
    func install(live: LiveStore) {
        self.live = live
        // HARD RULE (Mark, 2026-07-19): the notch NEVER appears or expands on
        // its own. No auto-reveal, no auto-pop, no done-flash reveal. It shows
        // for exactly two reasons: the pointer enters the notch area, or the
        // user clicks it. Pending prompts are discoverable via hover + sound.
        live.onPendingAppeared = nil
        live.onPendingCleared = nil
        live.onDoneFlash = nil
        observeScreenChanges()
        observeErrorState()
        observeFullscreen()
        installVerifyHook()
        build()
    }

    /// Verification hook: lets an external tool drive expand/collapse without a
    /// synthetic mouse click (used for side-by-side fidelity screenshots when the
    /// automation tool lacks Accessibility). Listens for a distributed
    /// notification; no effect on normal use.
    private func installVerifyHook() {
        DistributedNotificationCenter.default().addObserver(
            forName: NSNotification.Name("com.aiops.notch.verify"),
            object: nil, queue: .main
        ) { [weak self] note in
            guard let self else { return }
            let cmd = (note.object as? String) ?? "toggle"
            switch cmd {
            case "expand": self.expand()
            case "collapse": self.collapse()
            case "usage": self.openUsageDetail()
            case "settings": self.panelMode = .settings; if !self.isExpanded { self.expand() }
            case "activity": self.panelMode = .activity; if !self.isExpanded { self.expand() }
            default: self.toggleExpand()
            }
        }
    }

    /// Build the window on the target screen and show it collapsed. No-op if the
    /// window already exists or no screen is available yet.
    private func build() {
        guard window == nil, let screen = NotchGeometry.builtInOrMain() else { return }

        let geo = NotchGeometry(screen: screen)
        self.geometry = geo

        let frame = geo.windowFrame
        let win = NotchWindow(contentRect: frame)
        win.controller = self

        let container = PunchThroughView(frame: CGRect(origin: .zero, size: frame.size))
        container.controller = self

        let host = NSHostingView(rootView: NotchRootView(controller: self, state: AppState.shared, live: live ?? LiveStore.shared))
        host.frame = container.bounds
        host.autoresizingMask = [.width, .height]
        container.addSubview(host)

        win.contentView = container
        win.setFrame(frame, display: true)
        win.orderFrontRegardless()

        self.window = win
        self.punchView = container

        // `.always` shows the pill immediately; every other mode starts idle
        // (nothing on screen) and reveals on demand.
        isRevealed = (settings.visibility == .always)
        refreshHitRegion()
    }

    // MARK: State transitions

    func toggleExpand() { isExpanded ? collapse() : expand() }

    func expand() {
        guard !isExpanded else { return }
        autoExpanded = false          // user-initiated → don't auto-collapse
        hoverExpandTask?.cancel(); hoverExpandTask = nil
        hoverCollapseTask?.cancel(); hoverCollapseTask = nil
        hoverOpened = false           // explicit open — hover-out never closes it
        isRevealed = true
        isExpanded = true
        live?.setViewerOpen(true)     // server may hold prompts only while open
        refreshHitRegion()
        startClickOutsideMonitor()
        // Contract §2: panel.makeKey() on expand — keyboard (Return/D/Esc) works
        // immediately, no click required. Non-activating panel: the owning app is
        // still never activated.
        window?.makeKey()
    }

    /// Collapsed-pill ring tap (§1): open straight into the usage-detail sub-view.
    func openUsageDetail() {
        panelMode = .usage
        if isExpanded { return }
        expand()
    }

    /// Collapsed-pill sprite tap (§1): select the top session + expand into the
    /// conversation. Also used by grass-sprite taps with an explicit id.
    func openSession(_ sid: String? = nil) {
        selectedSessionId = sid ?? live?.topPending?.session_id ?? live?.ordered.first?.session_id
        panelMode = .activity
        if !isExpanded { expand() }
    }

    func collapse() {
        guard isExpanded else { return }
        // Cancel in-flight timers and clear hover state. Collapsing via the header
        // X (or click-outside) can leave the pointer *outside* the shrunken pill,
        // so no `mouseExited` will ever fire to clear `isHovered`. Without this
        // reset the hit region would stay bulged (hovered) forever, swallowing
        // clicks in a ring around the pill.
        hideTask?.cancel(); hideTask = nil
        autoCollapseTask?.cancel(); autoCollapseTask = nil
        hoverExpandTask?.cancel(); hoverExpandTask = nil
        hoverCollapseTask?.cancel(); hoverCollapseTask = nil
        hoverOpened = false
        autoExpanded = false
        isExpanded = false
        isPinned = false
        isHovered = false
        live?.setViewerOpen(false)   // island closed → terminals prompt normally
        panelMode = .activity        // next open starts fresh on the conversation
        selectedSessionId = nil
        // Fall back to the collapsed pill, then let scheduleHide fold it to
        // nothing if the pointer is away (a no-op in `.always`).
        refreshHitRegion()
        stopClickOutsideMonitor()
        window?.relinquishKey()
        scheduleHide()
    }

    func togglePin() { isPinned.toggle() }

    /// The settings gear changed the visibility mode. Apply it live: `.always`
    /// reveals now; the other modes hide immediately (unless expanded / hovered /
    /// attention is up).
    func applyVisibilityChange() {
        switch settings.visibility {
        case .always:
            hideTask?.cancel(); hideTask = nil
            reveal()
        case .auto, .attentionOnly:
            if !isExpanded && !isHovered && (live?.pendingCount ?? 0) == 0 { hide() }
        }
    }

    // MARK: Reveal / hide (visibility state machine)

    /// Put the collapsed pill on screen. Idempotent.
    private func reveal() {
        doneFlashTask?.cancel(); doneFlashTask = nil
        if !isRevealed { isRevealed = true; refreshHitRegion() }
    }

    /// Fold the pill back to nothing. No-op while expanded (the card owns the
    /// surface) or in `.always` mode.
    private func hide() {
        guard !isExpanded, settings.visibility != .always else { return }
        if isRevealed { isRevealed = false; refreshHitRegion() }
    }

    /// Schedule a hide after the exit debounce + grace, cancelling any prior
    /// pending hide. Guards re-check live state at fire time so a re-entered
    /// pointer, a pin, an open card, or a fresh prompt keeps the pill up.
    private func scheduleHide() {
        guard settings.visibility != .always else { return }
        hideTask?.cancel()
        hideTask = Task { [weak self] in
            guard let self else { return }
            try? await Task.sleep(for: self.hoverExitDebounce + self.hideGrace)
            if Task.isCancelled { return }
            if self.isExpanded || self.isPinned || self.isHovered { return }
            if self.pointerInsidePanel() { return }
            if (self.live?.pendingCount ?? 0) > 0 { return }
            self.hide()
        }
    }

    // MARK: (removed) Auto-pop / auto-reveal / done-flash
    //
    // Deleted 2026-07-19 on Mark's hard rule: the notch NEVER appears or
    // expands by itself — no attention reveal, no auto-expanded cards, no done
    // flash. The LiveStore hooks are left nil at install. Pending prompts are
    // discoverable by hovering the notch (pulse ring on the revealed pill) and
    // via SoundService. Do not reintroduce any code path that sets
    // `isRevealed` or `isExpanded` outside a user hover/click.

    // MARK: Error reveal (AppState account / server errors)

    /// Surface account/server errors on the pill in every mode — including
    /// `.attentionOnly`, whose contract promises reveals for error state. Errors
    /// live on AppState (expired token, usage-endpoint failure, login failure), not
    /// on LiveStore's session pendings, so the LiveStore hooks never catch them.
    /// Observe AppState and reveal on the no-error → error edge; fold back on the
    /// reverse edge (subject to the usual hover/pin/pending guards).
    private func observeErrorState() {
        guard errorObserver == nil else { return }
        errorObserver = AppState.shared.objectWillChange
            .sink { [weak self] in
                // objectWillChange fires BEFORE the value updates; defer so the read
                // below sees the new state.
                DispatchQueue.main.async { self?.handleErrorStateChange() }
            }
    }

    private func handleErrorStateChange() {
        // Account/system errors NEVER drive pill visibility. The old latch here
        // revealed the pill for needs-relogin accounts and only re-armed hiding
        // on hover-exit — with dead accounts it parked a permanent "attn · 0"
        // on screen, violating hidden-when-idle. Account state lives in the
        // island and the dashboard; the pill answers only to live sessions.
    }

    /// Is the pointer currently over whatever the notch is showing? Used so an
    /// auto-collapse / auto-hide never yanks the surface out from under Mark's
    /// cursor. Checks the active rect (expanded panel or the collapsed pill).
    private func pointerInsidePanel() -> Bool {
        guard let geo = geometry, let win = window else { return false }
        let p = NSEvent.mouseLocation
        let local = CGPoint(x: p.x - win.frame.minX, y: win.frame.maxY - p.y)
        let rect = isExpanded ? geo.expandedRect : geo.collapsedRect(hovered: isHovered)
        return rect.contains(local)
    }

    // MARK: Keyboard (only routed while the panel is key — see NotchWindow)
    //
    // NotchWindow.keyDown forwards here ONLY when the panel is key, which happens
    // exclusively on a click inside the expanded panel (NotchWindow.sendEvent).
    // While collapsed or un-clicked the panel is never key, so no keystroke is
    // ever intercepted from the frontmost app. Return = allow the top prompt,
    // D = deny it, Esc = collapse.
    func handleKeyDown(_ event: NSEvent) -> Bool {
        guard isExpanded, let live = live else { return false }
        switch event.keyCode {
        case 53: // Escape — contract: cancel a pending QUESTION first, then
                 // back out of a sub-view, then collapse.
            if let top = live.topRespondable, let p = top.pending, p.isQuestion {
                // "ask" hands the question back to the CLI's own prompt — the
                // non-destructive cancel (never a bare deny). topRespondable
                // skips bridge-tagged (read-only) sessions — §Phase2.
                live.respond(sessionId: top.session_id, pendingId: p.id, decision: "ask")
            } else if panelMode != .activity {
                panelMode = .activity
            } else {
                collapse()
            }
            return true
        case 36, 76: // Return / keypad Enter
            // Answer the OLDEST pending (== top card), stable against new prompts.
            // Mirror the card's primary action: a question with no answerable
            // options has no "allow" — its primary button is Acknowledge ("ask"),
            // so never fire a bare "allow" at it.
            if let top = live.topRespondable, let p = top.pending {
                let decision = (p.isQuestion && p.questionOptions.isEmpty) ? "ask" : "allow"
                live.respond(sessionId: top.session_id, pendingId: p.id, decision: decision)
            }
            return true
        default:
            if event.charactersIgnoringModifiers?.lowercased() == "d",
               let top = live.topRespondable, let p = top.pending {
                live.respond(sessionId: top.session_id, pendingId: p.id, decision: "deny")
                return true
            }
            return false
        }
    }

    // MARK: Hover (forwarded from PunchThroughView)

    // Mark's final interaction model (2026-07-19): hovering the notch/robot zone
    // expands the island DIRECTLY after a short sustain (no pill state exists).
    // Leaving the island folds it back unless the user engaged (clicked inside /
    // pinned). Nothing else ever opens or shows the UI.
    private let hoverExpandSustain: Duration = .milliseconds(250)
    private let hoverCollapseGrace: Duration = .milliseconds(700)
    private var hoverExpandTask: Task<Void, Never>?
    private var hoverCollapseTask: Task<Void, Never>?
    /// True while the island was opened by hover (not click). Cleared the moment
    /// the user clicks inside or pins — from then on only click-outside/X close it.
    private var hoverOpened = false

    /// Geometric truth: is the pointer REALLY inside the notch/robot hover zone
    /// right now? Tracking-area enter/exit events are unreliable here — every
    /// session update rebuilds the tracking area (refreshHitRegion), and an area
    /// torn down between enter and exit swallows the exit forever, latching
    /// `isHovered` true and expanding the island minutes later with the pointer
    /// nowhere near the notch. Never expand on events alone; verify position.
    private func pointerInHoverZone() -> Bool {
        guard let geo = geometry, let win = window else { return false }
        let p = NSEvent.mouseLocation
        let local = CGPoint(x: p.x - win.frame.minX, y: win.frame.maxY - p.y)
        return geo.hoverZoneRect.contains(local)
    }

    func hoverBegan() {
        // Mark's final rule (2026-07-19): hover does NOTHING. The island opens
        // on CLICK only (robot tap / notch click), closes on click-outside or X.
        // isHovered is still tracked (geometrically verified) purely so
        // pointer-inside guards elsewhere stay accurate.
        guard pointerInHoverZone() else { return }
        isHovered = true
    }

    func hoverEnded() {
        isHovered = false
        hoverExpandTask?.cancel(); hoverExpandTask = nil
        hoverCollapseTask?.cancel(); hoverCollapseTask = nil
    }

    /// A click landed inside the panel (NotchWindow makes itself key on that
    /// click). The user is engaged: hover-out must no longer auto-close.
    func panelEngaged() { hoverOpened = false }

    // MARK: Hit region + hover tracking

    /// The SwiftUI layer calls this when the pill's compact-idle state flips
    /// (session count crossing 0 with hide-sprite-when-idle on) so the hit rect
    /// tracks the narrower pill.
    func hitRegionChanged() { refreshHitRegion() }

    /// Compact-idle pill active (§1): hide-sprite-when-idle ON and 0 sessions.
    var isCompactIdle: Bool {
        NotchSettings.shared.hideSpriteWhenIdle && (live?.sessions.isEmpty ?? true)
    }

    private func refreshHitRegion() {
        guard let geo = geometry, let punch = punchView else { return }

        // Click/hit region: the island when expanded; otherwise just the robot
        // (when it's on screen). Everything else punches through to the app
        // under the notch.
        if isExpanded {
            punch.interactiveRect = geo.expandedRect
        } else if !(live?.sessions.isEmpty ?? true) || settings.visibility == .always {
            punch.interactiveRect = geo.robotRect
        } else {
            punch.interactiveRect = .zero
        }

        // Hover tracking stays ARMED over the notch+robot zone even with nothing
        // rendered, so a pointer-enter can hover-expand from a clean screen.
        let trackRect = isExpanded ? geo.expandedRect : geo.hoverZoneRect
        if let ta = trackingArea { punch.removeTrackingArea(ta) }
        let ta = NSTrackingArea(
            rect: trackRect,
            options: [.mouseEnteredAndExited, .activeAlways, .enabledDuringMouseDrag],
            owner: punch,
            userInfo: nil
        )
        punch.addTrackingArea(ta)
        trackingArea = ta

        // The re-add above may have swallowed a pending mouseExited. Re-derive
        // hover from the pointer's REAL position so a stale latch can never
        // expand the island later.
        if isHovered, !isExpanded, !pointerInHoverZone() {
            isHovered = false
            hoverExpandTask?.cancel(); hoverExpandTask = nil
        }
    }

    // MARK: Click-outside + Escape monitors (only while expanded)

    private func startClickOutsideMonitor() {
        stopClickOutsideMonitor()
        clickMonitorGlobal = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in
            self?.handleOutsideClick()
        }
        clickMonitorLocal = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] event in
            // Only clicks in the notch window itself are candidate outside-clicks.
            // The gear settings popover lives in its own `_NSPopoverWindow` (still
            // an app-local window, so it reaches the LOCAL monitor). Treating a
            // click there as "outside" would collapse the panel — tearing down the
            // popover's anchor (ExpandedView) before the picker/toggle/Quit action
            // fires. Gate on window identity so popover clicks are left alone;
            // clicks in other apps arrive via the GLOBAL monitor instead.
            if let self, event.window === self.window { self.handleOutsideClick() }
            return event
        }
    }

    private func stopClickOutsideMonitor() {
        if let m = clickMonitorGlobal { NSEvent.removeMonitor(m); clickMonitorGlobal = nil }
        if let m = clickMonitorLocal { NSEvent.removeMonitor(m); clickMonitorLocal = nil }
    }

    private func handleOutsideClick() {
        guard isExpanded, !isPinned, let geo = geometry, let win = window else { return }
        let p = NSEvent.mouseLocation // screen coords, Y up
        let local = CGPoint(x: p.x - win.frame.minX, y: win.frame.maxY - p.y) // → flipped container coords
        if !geo.expandedRect.contains(local) { collapse() }
    }

    // Escape reaches handleKeyDown because expand() calls window.makeKey()
    // (contract §2 Focus). The panel is a .nonactivatingPanel, so holding key
    // status never activates this app; collapse() relinquishes key so the
    // frontmost app gets its keystrokes back immediately.

    // MARK: Multi-display / resolution changes

    // MARK: Fullscreen etiquette (Mark, 2026-07-23)
    //
    // The notch window must NEVER sit over another app's fullscreen space —
    // a movie with a pixel robot on top is exactly the kind of thing nobody
    // thought about until it happened. Re-evaluated on space/app switches:
    // any other app owning a layer-0 window that covers the built-in screen
    // means fullscreen — the whole notch window orders out until the space
    // comes back. (Bounds/layer/PID via CGWindowList need no permissions.)
    private var fullscreenObservers: [NSObjectProtocol] = []
    private(set) var fullscreenActive = false

    private func observeFullscreen() {
        let nc = NSWorkspace.shared.notificationCenter
        for name in [NSWorkspace.activeSpaceDidChangeNotification,
                     NSWorkspace.didActivateApplicationNotification] {
            fullscreenObservers.append(nc.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                DispatchQueue.main.async { self?.evaluateFullscreen() }
            })
        }
        // Belt-and-braces: notifications can miss odd transitions (players
        // toggling their own fullscreen without a space switch). One cheap
        // window-list scan every 10s closes the gap.
        // 2s, not 10: this scan is the only working fullscreen defense (see
        // v3 note below) and one CGWindowList read is cheap. Keeps any missed
        // transition's robot-over-movie window to ~2s worst case.
        let t = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in
            DispatchQueue.main.async { self?.evaluateFullscreen() }
        }
        t.tolerance = 0.5
        evaluateFullscreen()
    }

    private func evaluateFullscreen() {
        guard let geo = geometry else { return }
        let size = geo.screen.frame.size
        // v2 (Mark, 2026-07-23: v1 missed real movies): on notched Macs a
        // fullscreen space sits BELOW the camera band, so the covering window
        // is screen-height MINUS the notch — v1 demanded full height and never
        // matched. Two signals now: (a) a layer-0 window covering the screen
        // below the notch band, AND (b) the menu bar window is GONE (layer 24
        // full-width strip) — which is what separates a fullscreen space from
        // a merely-maximized window, where the robot should stay.
        // v3 (Mark, 2026-07-23, live window-list dump during a Chrome fullscreen
        // video): the layer-24 menubar STRIP is a WindowServer backstop that
        // persists into fullscreen (observed: 1728x33 on screen while the video
        // covered everything) — "strip present" is NOT "menubar visible" and v2
        // stood down on it. The reliable signal is the STATUS ITEMS (clock,
        // wifi, third-party icons): individual layer-25 windows at the top edge
        // that order out with the menu bar in fullscreen (observed: zero in the
        // dump). Also observed: canJoinAllSpaces puts our window on fullscreen
        // spaces even without .fullScreenAuxiliary, so this scan is the ONLY
        // working defense, not a backup.
        let statusLevel = Int(CGWindowLevelForKey(.statusWindow))
        var covering = false
        var menubarPresent = false
        if let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                 kCGNullWindowID) as? [[String: Any]] {
            for w in list {
                guard let layer = w[kCGWindowLayer as String] as? Int,
                      let b = w[kCGWindowBounds as String] as? [String: CGFloat] else { continue }
                let wWidth = b["Width"] ?? 0, wHeight = b["Height"] ?? 0
                if layer == statusLevel && (b["Y"] ?? 999) < 44 && wHeight <= 44 {
                    menubarPresent = true
                    continue
                }
                if layer == 0,
                   let pid = w[kCGWindowOwnerPID as String] as? Int32,
                   pid != ProcessInfo.processInfo.processIdentifier,
                   wWidth >= size.width - 2,
                   wHeight >= size.height - geo.notchSize.height - 8 {
                    covering = true
                }
            }
        }
        let fullscreen = covering && !menubarPresent
        guard fullscreen != fullscreenActive else { return }
        fullscreenActive = fullscreen
        if fullscreen {
            if isExpanded { collapse() }
            window?.orderOut(nil)
        } else {
            window?.orderFrontRegardless()
            refreshHitRegion()
        }
    }

    private func observeScreenChanges() {
        guard screenObserver == nil else { return }
        screenObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in self?.handleScreenChange() }
        }
    }

    /// A display was added/removed/reconfigured. Build the window if we never
    /// managed to (headless launch), otherwise re-fit the existing one.
    private func handleScreenChange() {
        if window == nil { build() } else { rebuildGeometry() }
    }

    private func rebuildGeometry() {
        guard let win = window, let screen = NotchGeometry.builtInOrMain() else { return }
        let geo = NotchGeometry(screen: screen)
        self.geometry = geo
        let frame = geo.windowFrame
        win.setFrame(frame, display: true)
        punchView?.frame = CGRect(origin: .zero, size: frame.size)
        refreshHitRegion()
    }
}
