import SwiftUI

// MARK: - Notch SwiftUI layer — notchi-exact rebuild
//
// Implements docs/notchi-exact-design.md value-for-value:
//   §1 collapsed pill: notch+45 wide (234pt here), NO text — 15pt usage ring in
//      the left ear, 32pt pixel-art critter in the right ear, hover growth
//      7.5/side + 5 bottom with the exact springs, tap-slots, launch flourish.
//   §2 expanded island: 488×450 solid-black NotchIslandShape(19/24), shadow
//      0.7/6, springs (0.5,0.78)/(0.36,0.88), grass strip with per-session
//      sprites, 32pt-circle chrome, 402 content column, conversation activity
//      area (iMessage prompt bubble, tool rows, working verb, question card),
//      shared usage bar, MorphingText, full TerminalColors palette (§3).
// Deliberate deviations (Mark's): hidden-when-idle visibility modes stay; the
// extra data (multi-account switching, recents, automations) lives in the gear
// settings sub-view, never the main panel.

// MARK: §3 TerminalColors palette (exact values)

enum TerminalColors {
    static let green            = Color(red: 0.4, green: 0.75, blue: 0.45)
    static let amber            = Color(red: 1.0, green: 0.7, blue: 0.0)
    static let red              = Color(red: 1.0, green: 0.3, blue: 0.3)
    static let claudeOrange     = Color(red: 0.85, green: 0.47, blue: 0.34)
    static let claudeOrangeDeep = Color(red: 0.78, green: 0.36, blue: 0.19)
    static let codexAccent      = Color(red: 0.4, green: 0.435, blue: 0.945)
    static let codexAccentDeep  = Color(red: 0.25, green: 0.28, blue: 0.72)
    static let iMessageBlue     = Color(red: 0.0, green: 0.478, blue: 1.0)
    static let planMode         = Color(red: 72 / 255, green: 150 / 255, blue: 140 / 255)
    static let whatsappGreen    = Color(red: 37 / 255, green: 211 / 255, blue: 102 / 255) // #25D366
    static let acceptEdits      = Color(red: 169 / 255, green: 137 / 255, blue: 248 / 255)
    static let primaryText      = Color.white.opacity(0.9)
    static let secondaryText    = Color.white.opacity(0.5)
    static let dimmedText       = Color.white.opacity(0.3)
    static let subtleBackground = Color.white.opacity(0.04)
    static let hoverBackground  = Color.white.opacity(0.08)
}

// Legacy state colours — still used by the settings sub-view's account rows.
extension Color {
    static let notchWorking  = Color(red: 0.353, green: 0.784, blue: 0.980) // #5AC8FA
    static let notchNeedsYou = Color(red: 1.000, green: 0.624, blue: 0.039) // #FF9F0A
    static let notchDone     = Color(red: 0.196, green: 0.843, blue: 0.294) // #32D74B
    static let notchError    = Color(red: 1.000, green: 0.271, blue: 0.227) // #FF453A
    static let notchCompact  = Color(red: 0.749, green: 0.549, blue: 0.980) // #BF8CFA
}

// MARK: - Shared helpers

/// Active Claude account's session-limit percent (falls back to worst weekly).
@MainActor func activeSessionPercent(_ s: AppState) -> Int {
    guard let acc = s.activeClaudeAccount, let limits = acc.usage?.limits else { return 0 }
    if let session = limits.first(where: { $0.kind == "session" }) { return session.percent ?? 0 }
    return acc.worstWeeklyPercent
}

/// Deterministic per-session hash (djb2) — stable across launches, unlike
/// String.hashValue. Drives grass x-position + animation phase seeds.
func stableHash(_ s: String) -> Int {
    var h: UInt64 = 5381
    for b in s.utf8 { h = (h &* 33) &+ UInt64(b) }
    return Int(h & 0x7fffffff)
}

/// Session state → critter animation (contract wiring: working→working,
/// needs_permission/question→waiting, compacting→compacting, error→sob,
/// done→idle).
func critterState(_ s: LiveSession) -> CritterState {
    switch s.state {
    case "working": return .working
    case "needs_permission", "question": return .waiting
    case "compacting": return .compacting
    case "error": return .sob
    default: return .idle
    }
}

func critterVariant(_ s: LiveSession?) -> CritterVariant {
    (s?.providerName == "codex") ? .codex : .claude
}

func providerAccent(_ s: LiveSession?) -> Color {
    (s?.providerName == "codex") ? TerminalColors.codexAccent : TerminalColors.claudeOrange
}

// MARK: - MorphingText (§2c: blur 6 out 0.11s → swap at 70ms → blur 0 in 0.18s)

struct MorphingText: View {
    let text: String
    var font: Font = .system(size: 11, weight: .medium)
    var color: Color = TerminalColors.secondaryText

    @State private var shown: String = ""
    @State private var blur: CGFloat = 0
    @State private var fade: Double = 1
    @State private var generation = 0

    var body: some View {
        Text(shown)
            .font(font)
            .foregroundStyle(color)
            .blur(radius: blur)
            .opacity(fade)
            .onAppear { shown = text }
            .onChange(of: text) { newValue in
                generation += 1
                let gen = generation
                withAnimation(.easeIn(duration: 0.11)) { blur = 6; fade = 0 }
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.07) {
                    guard gen == generation else { return }
                    shown = newValue
                    withAnimation(.easeOut(duration: 0.18)) { blur = 0; fade = 1 }
                }
            }
    }
}

// MARK: - Usage ring (§1 left ear: 15pt diameter, 3pt stroke)

struct UsageRingView: View {
    let percent: Int
    var stale: Bool = false

    private var color: Color {
        if percent >= 90 { return TerminalColors.red }
        if percent >= 70 { return TerminalColors.amber }
        return TerminalColors.green
    }

    var body: some View {
        ZStack {
            // Track: 0.28 opacity, butt cap. Progress: round cap, from 12 o'clock.
            Circle()
                .stroke(color.opacity(0.28), style: StrokeStyle(lineWidth: 3, lineCap: .butt))
            Circle()
                .trim(from: 0, to: CGFloat(min(max(percent, 0), 100)) / 100)
                .stroke(color, style: StrokeStyle(lineWidth: 3, lineCap: .round))
                .rotationEffect(.degrees(-90))
        }
        .frame(width: 15, height: 15)
        .opacity(stale ? 0.5 : 1)   // stale usage = 0.5 opacity
    }
}

// MARK: - Content-swap transition (§2c: blur + xOffset, staggered in/out)

struct BlurSwapModifier: ViewModifier {
    let blur: CGFloat
    let x: CGFloat
    let opacity: Double
    func body(content: Content) -> some View {
        content.blur(radius: blur).offset(x: x).opacity(opacity)
    }
}

extension AnyTransition {
    /// Insertion: blur 12 + x 22, easeOut 0.22 delay 0.05. Removal: blur 8 +
    /// x −18, easeIn 0.14.
    static var contentSwap: AnyTransition {
        .asymmetric(
            insertion: .modifier(
                active: BlurSwapModifier(blur: 12, x: 22, opacity: 0),
                identity: BlurSwapModifier(blur: 0, x: 0, opacity: 1)
            ).animation(.easeOut(duration: 0.22).delay(0.05)),
            removal: .modifier(
                active: BlurSwapModifier(blur: 8, x: -18, opacity: 0),
                identity: BlurSwapModifier(blur: 0, x: 0, opacity: 1)
            ).animation(.easeIn(duration: 0.14))
        )
    }
}

// MARK: - Root switcher

struct NotchRootView: View {
    @ObservedObject var controller: NotchController
    @ObservedObject var state: AppState
    @ObservedObject var live: LiveStore

    var body: some View {
        ZStack(alignment: .top) {
            if let geo = controller.geometry {
                if controller.isExpanded {
                    ExpandedView(controller: controller, state: state, live: live, geo: geo)
                        .transition(.asymmetric(
                            insertion: .scale(scale: 0.85, anchor: .top).combined(with: .opacity),
                            // Sprite-handoff collapse timing (§2a): 0.16 easeOut.
                            removal: .scale(scale: 0.92, anchor: .top).combined(with: .opacity)
                                .animation(.easeOut(duration: 0.16))
                        ))
                } else if !live.sessions.isEmpty || NotchSettings.shared.visibility == .always {
                    // Mark's final collapsed design (2026-07-19): the ONLY thing
                    // visible is a little robot right of the notch. No pill, no
                    // ring, nothing wider or lower than the hardware notch.
                    // Hover the notch/robot → the island expands directly.
                    CritterView(state: robotState,
                                variant: critterVariant(live.sessions.values.first),
                                size: NotchGeometry.robotSize,
                                seed: stableHash("robot-badge"))
                        .position(x: geo.robotRect.midX, y: geo.robotRect.midY)
                        .onTapGesture { controller.toggleExpand() }
                        .transition(.scale(scale: 0.8, anchor: .bottom).combined(with: .opacity))
                }
                // else: IDLE, no sessions — render nothing at all.
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        // §2 springs: expand (0.5, 0.78), collapse (0.36, 0.88).
        .animation(controller.isExpanded
                   ? .spring(response: 0.5, dampingFraction: 0.78)
                   : .spring(response: 0.36, dampingFraction: 0.88),
                   value: controller.isExpanded)
        .animation(.easeOut(duration: 0.15), value: live.sessions.isEmpty)
        // Keep the hit rect in sync with robot appearance/disappearance.
        .onChange(of: live.sessions.count) { _ in controller.hitRegionChanged() }
    }

    /// Robot animation state mirrors the highest-priority live session.
    /// Bridge-tagged (WhatsApp) sessions count here like any other — a working
    /// WhatsApp task animates the robot, a pending one pulls it to `waiting`
    /// (§Phase2 dividend: highestPriorityState spans ALL sessions, untagged
    /// and bridge alike).
    private var robotState: CritterState {
        switch live.highestPriorityState {
        case .attention: return .waiting
        case .compacting: return .compacting
        case .working: return .working
        default: return .idle
        }
    }
}

// MARK: - Notch silhouette shape (collapsed pill: top 6 / bottom 14)

struct NotchShape: Shape {
    var topRadius: CGFloat
    var bottomRadius: CGFloat
    var bezel: CGPath? = nil

    func path(in rect: CGRect) -> Path {
        if let bezel = bezel {
            return Path(NotchGeometry.fit(bezel, into: rect))
        }
        let tr = min(topRadius, rect.width / 2)
        let br = min(bottomRadius, rect.width / 2)
        var p = Path()
        p.move(to: CGPoint(x: rect.minX + tr, y: rect.minY))
        p.addLine(to: CGPoint(x: rect.maxX - tr, y: rect.minY))
        p.addQuadCurve(to: CGPoint(x: rect.maxX, y: rect.minY + tr),
                       control: CGPoint(x: rect.maxX, y: rect.minY))
        p.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY - br))
        p.addQuadCurve(to: CGPoint(x: rect.maxX - br, y: rect.maxY),
                       control: CGPoint(x: rect.maxX, y: rect.maxY))
        p.addLine(to: CGPoint(x: rect.minX + br, y: rect.maxY))
        p.addQuadCurve(to: CGPoint(x: rect.minX, y: rect.maxY - br),
                       control: CGPoint(x: rect.minX, y: rect.maxY))
        p.addLine(to: CGPoint(x: rect.minX, y: rect.minY + tr))
        p.addQuadCurve(to: CGPoint(x: rect.minX + tr, y: rect.minY),
                       control: CGPoint(x: rect.minX, y: rect.minY))
        p.closeSubpath()
        return p
    }
}

// MARK: - Expanded-island silhouette (§2: NotchShape top 19 / bottom 24)
//
// Flat full-width top edge; convex quarter-turn shoulders of radius 19 whose
// control point sits on the top edge (walls inset 19); bottom corners radius 24
// with control on the bottom edge (bottom width = W − 2×(19+24)).

struct NotchIslandShape: Shape {
    var topRadius: CGFloat = 19
    var bottomRadius: CGFloat = 24

    func path(in rect: CGRect) -> Path {
        let tr = min(topRadius, rect.width / 2)
        let br = min(bottomRadius, (rect.width / 2) - tr)
        var p = Path()
        p.move(to: CGPoint(x: rect.minX, y: rect.minY))
        p.addQuadCurve(to: CGPoint(x: rect.minX + tr, y: rect.minY + tr),
                       control: CGPoint(x: rect.minX + tr, y: rect.minY))
        p.addLine(to: CGPoint(x: rect.minX + tr, y: rect.maxY - br))
        p.addQuadCurve(to: CGPoint(x: rect.minX + tr + br, y: rect.maxY),
                       control: CGPoint(x: rect.minX + tr, y: rect.maxY))
        p.addLine(to: CGPoint(x: rect.maxX - tr - br, y: rect.maxY))
        p.addQuadCurve(to: CGPoint(x: rect.maxX - tr, y: rect.maxY - br),
                       control: CGPoint(x: rect.maxX - tr, y: rect.maxY))
        p.addLine(to: CGPoint(x: rect.maxX - tr, y: rect.minY + tr))
        p.addQuadCurve(to: CGPoint(x: rect.maxX, y: rect.minY),
                       control: CGPoint(x: rect.maxX - tr, y: rect.minY))
        p.closeSubpath()
        return p
    }
}

// MARK: - §1 Collapsed pill — ring + sprite, ZERO text

struct CollapsedPillView: View {
    @ObservedObject var controller: NotchController
    @ObservedObject var state: AppState
    @ObservedObject var live: LiveStore
    @ObservedObject var settings = NotchSettings.shared
    let geo: NotchGeometry

    // One-shot launch flourish (per process): sprite waves + iridescent sweep.
    private static var didFlourish = false
    @State private var flourishWave = false
    @State private var sweep: CGFloat = -1.5     // sweep position, −1.5…+1.5 × width

    var body: some View {
        let hovered = controller.isHovered
        let compact = settings.hideSpriteWhenIdle && live.sessions.isEmpty
        let base = compact ? geo.compactIdleSize : geo.collapsedSize
        // Hover growth §1: +7.5pt per side, +5pt bottom.
        let w = base.width + (hovered ? NotchGeometry.hoverGrowX * 2 : 0)
        let h = base.height + (hovered ? NotchGeometry.hoverGrowY : 0)

        // Parametric NotchShape(6,14) — the contract's own fallback branch. The
        // private-API bezel fit was tuned for the old wider pill and renders
        // asymmetric black at the exact 234pt width, poking the sprite past the
        // silhouette; the parametric shape is symmetric and spec-conformant.
        ZStack(alignment: .top) {
            NotchShape(topRadius: 6, bottomRadius: 14)
                .fill(Color.black)
            if !compact {
                slots(hovered: hovered)
                    .frame(height: geo.notchSize.height)
            }
            if sweep > -1.5 { sweepOverlay(width: w, height: h) }
        }
        .frame(width: w, height: h)
        .clipShape(NotchShape(topRadius: 6, bottomRadius: 14))
        .contentShape(Rectangle())
        .onTapGesture { controller.toggleExpand() }
        // Hover springs §1: enter (0.36, 0.74), exit (0.28, 0.96).
        .animation(hovered
                   ? .spring(response: 0.36, dampingFraction: 0.74)
                   : .spring(response: 0.28, dampingFraction: 0.96),
                   value: hovered)
        // Collapsed-mode (compact ⇄ full) animation: easeInOut 0.18.
        .animation(.easeInOut(duration: 0.18), value: compact)
        .onAppear { runLaunchFlourish() }
    }

    // The two configurable slots, each `.frame(width: sideWidth)` (45pt), with
    // the middle spacer `notchWidth − closedTopRadius(6) − sideWidth`. No text.
    @ViewBuilder private func slots(hovered: Bool) -> some View {
        let slot = geo.sideSlot
        let centre = geo.hasNotch ? geo.notchSize.width : geo.collapsedSize.width - slot
        let mid = max(0, centre - 6 - slot)
        HStack(spacing: 0) {
            // LEFT ear — usage ring 15pt/3pt at x −(sideWidth/4 + 6), y −1
            // (hover: +6 further out, y +2). Tap → usage detail + expand.
            UsageRingView(percent: activeSessionPercent(state), stale: usageStale)
                .offset(x: -(slot / 4 + 6) - (hovered ? 6 : 0),
                        y: -1 + (hovered ? 2 : 0))
                .frame(width: slot, height: geo.notchSize.height)
                .contentShape(Rectangle())
                .gesture(DragGesture(minimumDistance: 0)
                    .onEnded { _ in controller.openUsageDetail() })

            Color.clear.frame(width: mid)

            // RIGHT ear — sprite slot at x +15, y −2 (hover: +6/+3, scale 1.08
            // anchored bottom). Tap → select session + expand.
            // notchi's 32pt sprite frame contains art with generous internal
            // margins — the visible creature is ~60% of the notch height. Our
            // grid fills its frame edge-to-edge, so render at 20pt and pin the
            // feet to the pill's bottom curve; full-bleed 32pt reads gigantic
            // and pokes out of the silhouette.
            CritterView(state: earState, variant: earVariant, size: 20, seed: earSeed)
                .scaleEffect((hovered ? 1.08 : 1.0) * (flourishWave ? 1.2 : 1.0), anchor: .bottom)
                .offset(x: 15 + (hovered ? 6 : 0) + (flourishWave ? 5 : 0),
                        y: -2 + (hovered ? 3 : 0))
                .frame(width: slot, height: geo.notchSize.height, alignment: .bottom)
                .padding(.bottom, 2)
                .contentShape(Rectangle())
                .gesture(DragGesture(minimumDistance: 0)
                    .onEnded { _ in controller.openSession() })
        }
    }

    private var usageStale: Bool {
        guard let acc = state.activeClaudeAccount else { return true }
        return acc.usage == nil || acc.usageError != nil
    }

    /// Ear sprite: reflects the highest-priority live session; waves during the
    /// done flash and the launch flourish.
    private var earState: CritterState {
        if flourishWave || controller.doneFlashActive { return .waving }
        switch live.highestPriorityState {
        case .attention: return .waiting
        case .compacting: return .compacting
        case .working: return .working
        default: return .idle
        }
    }

    private var earVariant: CritterVariant { critterVariant(live.topPending ?? live.notchOrdered.first) }
    private var earSeed: Int { stableHash((live.topPending ?? live.notchOrdered.first)?.session_id ?? "ear") }

    // Launch flourish (once): after a 1.0s delay, 0.45s easeInOut prep — sprite
    // waves (scale 1.2, xOffset 5) while an iridescent glow sweeps the pill.
    private func runLaunchFlourish() {
        guard !Self.didFlourish else { return }
        Self.didFlourish = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) {
            withAnimation(.easeInOut(duration: 0.45)) { flourishWave = true }
            sweep = -1.5
            withAnimation(.easeInOut(duration: 1.2).delay(0.2)) { sweep = 1.5 }
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.2) {
                withAnimation(.easeInOut(duration: 0.45)) { flourishWave = false }
                sweep = -1.5
            }
        }
    }

    @ViewBuilder private func sweepOverlay(width: CGFloat, height: CGFloat) -> some View {
        LinearGradient(colors: [.clear,
                                Color.white.opacity(0.18),
                                Color(red: 0.6, green: 0.85, blue: 1.0).opacity(0.22),
                                Color(red: 1.0, green: 0.7, blue: 0.9).opacity(0.18),
                                .clear],
                       startPoint: .leading, endPoint: .trailing)
            .frame(width: width * 0.5, height: height)
            .offset(x: sweep * width * 0.75)
            .allowsHitTesting(false)
    }
}

// MARK: - §2 Expanded island

struct ExpandedView: View {
    @ObservedObject var controller: NotchController
    @ObservedObject var state: AppState
    @ObservedObject var live: LiveStore
    @ObservedObject var settings = NotchSettings.shared
    let geo: NotchGeometry

    @State private var bounce: CGFloat = 1
    @State private var chromeIn = false
    @State private var headerIn = false
    @State private var grassIn = false

    private var islandW: CGFloat { NotchGeometry.expandedWidth }        // 488
    private var islandH: CGFloat { NotchGeometry.expandedTotalHeight }  // 450
    private var notchH: CGFloat { geo.notchSize.height }
    /// Content column height: 450 − notchHeight − 24 (≈393 here).
    private var panelH: CGFloat { islandH - notchH - 24 }
    /// Grass strip (Mark, 2026-07-20: "less high"): notchHeight + 70 — just
    /// enough for the 64pt critters standing on the bottom edge + 6pt air.
    /// Was panelH × 0.3 + notchH (≈151); now ≈103 on this Mac.
    private var grassH: CGFloat { notchH + 70 }
    /// Thin chrome strip under the grass holding ALL the buttons (never on the
    /// robot area).
    private let stripH: CGFloat = 32

    /// Conversation target: explicit selection → top pending → most recent.
    /// The fallback walks `notchOrdered`, so a registry-discovered idle terminal
    /// never becomes the conversation the island opens on.
    private var current: LiveSession? {
        if let id = controller.selectedSessionId, let s = live.sessions[id] { return s }
        return live.topPending ?? live.notchOrdered.first
    }

    var body: some View {
        ZStack(alignment: .top) {
            // §2: solid black — no material, no vibrancy, no border stroke.
            // Shadow black 0.7, radius 6.
            NotchIslandShape(topRadius: 19, bottomRadius: 24)
                .fill(Color.black)
                .shadow(color: .black.opacity(0.7), radius: 6)

            // Mark, 2026-07-20: grass (shorter) → thin button strip → content.
            // Chrome never overlays the robot area.
            VStack(spacing: 0) {
                grassStrip
                chromeRow
                contentColumn
            }
            .frame(width: islandW, height: islandH, alignment: .top)
            .clipShape(NotchIslandShape(topRadius: 19, bottomRadius: 24))
        }
        .frame(width: islandW, height: islandH)
        .scaleEffect(bounce, anchor: .top)
        .onChange(of: controller.bounceToken) { _ in fireBounce() }
        .onAppear {
            // Sprite handoff morph: expand 0.2s (collapse 0.16 rides the root
            // removal). Chrome staggered in: −12 easeOut 0.22 delay 0.08; header
            // −8 easeOut 0.2 delay 0.12.
            withAnimation(.easeOut(duration: 0.2)) { grassIn = true }
            withAnimation(.easeOut(duration: 0.22).delay(0.08)) { chromeIn = true }
            withAnimation(.easeOut(duration: 0.2).delay(0.12)) { headerIn = true }
        }
    }

    private func fireBounce() {
        bounce = 1.05
        withAnimation(.spring(response: 0.32, dampingFraction: 0.55)) { bounce = 1 }
    }

    // MARK: §2a Grass strip — the identity

    @ViewBuilder private var grassStrip: some View {
        ZStack(alignment: .topLeading) {
            PixelGrassView(tile: 80)
                .frame(width: islandW, height: grassH)

            // One 64pt critter per live session, standing ON the grass bottom
            // edge, x hashed into the 0.1–0.9 band, depth-sorted by y offset.
            ForEach(spriteOrder) { s in
                GrassCritter(session: s,
                             selected: s.session_id == current?.session_id,
                             grassSize: CGSize(width: islandW, height: grassH),
                             number: live.number(for: s.session_id)) {
                    controller.openSession(s.session_id)
                }
            }

            // (Collapse chevron removed — it duplicated the X, which now lives
            // in the strip below the grass. Nothing interactive on the grass
            // except the critters.)
        }
        .frame(width: islandW, height: grassH)
        .opacity(grassIn ? 1 : 0)
    }

    // One critter per session the notch shows — registry-only idle sessions are
    // filtered out upstream so the grass doesn't fill with strangers.
    private var spriteOrder: [LiveSession] {
        live.notchOrdered.sorted { grassDepth($0.session_id) < grassDepth($1.session_id) }
    }

    private func grassDepth(_ sid: String) -> Int { (stableHash(sid) / 7) % 9 }

    // MARK: §2b Chrome — floats over the grass

    @ViewBuilder private var chromeRow: some View {
        HStack(spacing: 0) {
            if controller.panelMode == .activity {
                HStack(spacing: 8) {
                    PanelHeaderButton(system: controller.isPinned ? "pin.fill" : "pin",
                                      active: controller.isPinned, compact: true) { controller.togglePin() }
                    PanelHeaderButton(system: settings.soundsEnabled ? "bell" : "bell.slash",
                                      compact: true) {
                        settings.soundsEnabled.toggle()
                    }
                }
            } else {
                // Back button replaces pin+bell in sub-views:
                // chevron.left 11 semibold + "Back" 12 medium, white 0.7.
                Button { controller.panelMode = .activity } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "chevron.left")
                            .font(.system(size: 11, weight: .semibold))
                        Text("Back")
                            .font(.system(size: 12, weight: .medium))
                    }
                    .foregroundStyle(.white.opacity(0.7))
                    .padding(.horizontal, 8)
                    .frame(height: 32)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            Spacer()
            HStack(spacing: 8) {
                // Gear (the spec's red 6×6 update dot at −6,+6 only renders when
                // an update is available — this build has no updater, so none).
                if controller.panelMode != .help {
                    PanelHeaderButton(system: "questionmark", compact: true) { controller.panelMode = .help }
                }
                if controller.panelMode != .settings {
                    PanelHeaderButton(system: "gearshape", compact: true) { controller.panelMode = .settings }
                }
                PanelHeaderButton(system: "xmark", compact: true) { controller.collapse() }
            }
        }
        // Same coordinate system as everything below: the 402pt content column
        // with 12pt insets — so the pin's left edge == the first tab's capsule
        // edge, and gear/X end where the content does (Mark, 2026-07-20).
        .padding(.horizontal, 12)
        .frame(width: 402)
        .frame(width: islandW, height: stripH)
        .background(Color.white.opacity(0.03))
        .overlay(alignment: .bottom) { Divider().background(Color.white.opacity(0.08)) }
        .offset(y: chromeIn ? 0 : -12)
        .opacity(chromeIn ? 1 : 0)
    }

    // MARK: §2c/§2d Content column (width 402)

    @ViewBuilder private var contentColumn: some View {
        VStack(spacing: 0) {
            // No clearance spacer — the VStack places this below grass + strip.
            Group {
                switch controller.panelMode {
                case .activity:
                    activityView
                        .transition(.contentSwap)
                case .usage:
                    UsageDetailView(state: state)
                        .transition(.contentSwap)
                case .settings:
                    SettingsSubView(controller: controller, state: state)
                        .transition(.contentSwap)
                case .help:
                    HelpSubView()
                        .transition(.contentSwap)
                }
            }
            .animation(.easeOut(duration: 0.22), value: controller.panelMode)
        }
        // Fills exactly what's left under grass + strip (no stale notch-band
        // padding — that was the dead black gap, and it clipped the usage bar).
        .frame(width: 402, height: islandH - grassH - stripH, alignment: .top)
    }

    // MARK: Activity (the conversation)

    @ViewBuilder private var activityView: some View {
        VStack(spacing: 0) {
            // (No divider here — the chrome strip above already ends in one.)
            if let s = current {
                sessionLabelRow(s)
                    .padding(.top, 8)
                    .padding(.bottom, 10)
                    .padding(.horizontal, 12)
                    .offset(y: headerIn ? 0 : -8)
                    .opacity(headerIn ? 1 : 0)
                ConversationView(session: s, live: live) { jump(s) }
                    .padding(.horizontal, 12)
                    .id(s.session_id)
                    .transition(.contentSwap)
                Spacer(minLength: 0)
            } else {
                Spacer()
                // Empty state: 14pt medium white 0.5 / 12pt white 0.3, centered.
                VStack(spacing: 4) {
                    Text("Waiting for activity")
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(TerminalColors.secondaryText)
                    Text("Sessions appear when a CLI is running")
                        .font(.system(size: 12))
                        .foregroundStyle(TerminalColors.dimmedText)
                }
                Spacer()
            }
            // §2d shared usage bar — tap → usage detail, spring (0.35, 0.85).
            SharedUsageBar(state: state, live: live) {
                withAnimation(.spring(response: 0.35, dampingFraction: 0.85)) {
                    controller.panelMode = .usage
                }
            }
            .padding(.horizontal, 12)
            .padding(.bottom, 5)
        }
        .animation(.easeOut(duration: 0.22), value: current?.session_id)
    }

    // Session TABS (Mark, 2026-07-20: "tabs to show active sessions") — one tab
    // per live session where the static label row used to be. Click switches the
    // conversation; the current tab is highlighted. Bridge-tagged sessions keep
    // the WhatsApp-green dot + chat label; local ones show their state dot +
    // "AI Ops #N". Mode badge stays on the right.
    @ViewBuilder private func sessionLabelRow(_ s: LiveSession) -> some View {
        HStack(spacing: 6) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(live.notchOrdered, id: \.session_id) { t in
                        sessionTab(t, isCurrent: t.session_id == s.session_id)
                    }
                }
            }
            Spacer(minLength: 8)
            if let mode = s.pending?.payload?.permission_mode {
                if mode == "plan" {
                    Text("Plan Mode")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(TerminalColors.planMode)
                } else if mode == "acceptEdits" {
                    Text("Accept Edits")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(TerminalColors.acceptEdits)
                }
            }
        }
    }

    /// One session tab: state/WhatsApp dot + label, capsule highlight when
    /// current, click to switch the conversation view to that session.
    @ViewBuilder private func sessionTab(_ t: LiveSession, isCurrent: Bool) -> some View {
        Button {
            controller.selectedSessionId = t.session_id
        } label: {
            HStack(spacing: 5) {
                Circle()
                    .fill(t.isBridge ? TerminalColors.whatsappGreen : stateColor(t))
                    .frame(width: 6, height: 6)
                // Title prefers the CLI's own registry session name — "AI Ops #N"
                // is only the fallback for sessions the registry doesn't cover.
                Text(t.title(number: live.number(for: t.session_id)))
                    .font(.system(size: 11, weight: isCurrent ? .semibold : .medium))
                    .foregroundStyle(.white.opacity(isCurrent ? 0.9 : 0.45))
                    .lineLimit(1)
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 4)
            .background(Capsule().fill(Color.white.opacity(isCurrent ? 0.08 : 0)))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
    }

    private func stateColor(_ t: LiveSession) -> Color {
        switch t.state {
        case "needs_permission", "question": return .notchNeedsYou
        case "working": return .notchWorking
        case "compacting": return .notchCompact
        case "done": return .notchDone
        default: return Color.white.opacity(0.35)
        }
    }

    /// Fallback jump to the hosting terminal (question card's "Open terminal").
    private func jump(_ s: LiveSession) {
        if !TerminalJump.focus(cliPid: s.cli_pid) {
            state.resume(s.session_id)
        }
    }
}

// MARK: - Grass critter (64pt, glow when selected/hovered)

struct GrassCritter: View {
    let session: LiveSession
    let selected: Bool
    let grassSize: CGSize
    let number: Int
    let onTap: () -> Void

    @State private var hovering = false

    private var seed: Int { stableHash(session.session_id) }
    /// x position hashed stable per session id, 0.1–0.9 width band.
    private var x: CGFloat { grassSize.width * (0.1 + 0.8 * CGFloat(seed % 1000) / 999.0) }
    private var yLift: CGFloat { CGFloat((seed / 7) % 9) }

    var body: some View {
        ZStack {
            // Glow ellipse (0.4, 0.7, 1.0), 0.85×0.25 of sprite size, blur 8.
            // Hover 0.3 / selected 0.7.
            Ellipse()
                .fill(Color(red: 0.4, green: 0.7, blue: 1.0))
                .frame(width: 64 * 0.85, height: 64 * 0.25)
                .blur(radius: 8)
                .opacity(selected ? 0.7 : (hovering ? 0.3 : 0))
                .offset(y: 24)
            CritterView(state: critterState(session),
                        variant: critterVariant(session),
                        size: 64,
                        seed: seed)
            // Bridge-tagged session: WhatsApp-green dot over the critter's head
            // so a WhatsApp task is identifiable at a glance (§Phase2 dividend).
            if session.isBridge {
                Circle()
                    .fill(TerminalColors.whatsappGreen)
                    .frame(width: 7, height: 7)
                    .offset(y: -38)
            }
        }
        .position(x: x, y: grassSize.height - 32 - yLift)
        .onHover { hovering = $0 }
        .onTapGesture(perform: onTap)
        .help(session.isBridge ? "\(session.bridgeTitle) — read-only until Phase 3"
                               : "AI Ops #\(number) — \(session.projectName)")
    }
}

// MARK: - Conversation (scroll max 200, auto-scroll bottom easeOut 0.2)

struct ConversationView: View {
    let session: LiveSession
    @ObservedObject var live: LiveStore
    let onOpenTerminal: () -> Void

    /// Composer draft. The view is `.id(session_id)`-keyed by the caller, so
    /// switching sessions rebuilds it and each session starts from empty rather
    /// than inheriting another session's half-typed message.
    @State private var draft = ""
    @FocusState private var composerFocused: Bool

    private var accent: Color { providerAccent(session) }

    /// Composer visibility: the server's `can_message` verdict, and never a
    /// bridge-tagged session (§Phase2 read-only rule). Both must hold — a
    /// pre-registry server sends neither field, so no composer appears at all.
    private var canCompose: Bool { session.canMessage && !session.isBridge }

    var body: some View {
        VStack(spacing: 0) {
            transcript
            if canCompose { composer }
        }
    }

    @ViewBuilder private var transcript: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    // User prompt = iMessage bubble: right-aligned, 13pt,
                    // h14 v10 padding, r18, iMessageBlue, bottom padding 8.
                    if let prompt = session.last_user_prompt, !prompt.isEmpty {
                        HStack {
                            Spacer(minLength: 40)
                            Text(prompt)
                                .font(.system(size: 13))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 14)
                                .padding(.vertical, 10)
                                .background(RoundedRectangle(cornerRadius: 18)
                                    .fill(TerminalColors.iMessageBlue))
                        }
                        .padding(.bottom, 8)
                    }

                    // Tool rows: 5×5 dot + 13pt semibold name + 12pt detail.
                    ForEach(session.events) { ev in
                        ToolRowView(event: ev, accent: accent)
                    }

                    // Final assistant text tail (server recent_assistant), led
                    // by a small blue bullet as in the reference frames.
                    if let tail = session.assistantTail, let text = tail.text, !text.isEmpty {
                        HStack(alignment: .top, spacing: 8) {
                            Circle()
                                .fill(Color(red: 0.4, green: 0.7, blue: 1.0))
                                .frame(width: 5, height: 5)
                                .padding(.top, 6)
                            Text(text)
                                .font(.system(size: 13))
                                .foregroundStyle(TerminalColors.primaryText)
                                .lineLimit(6)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(.vertical, 4)
                    }

                    // Working verb: "✳ Verb…" 12pt italic, leading 13, provider
                    // accent (server sends spinner_verb; ✳ per reference frames).
                    if session.state == "working" {
                        MorphingText(text: "✳ " + (session.spinner_verb ?? "Working") + "…",
                                     font: .system(size: 12).italic(),
                                     color: accent)
                            .padding(.leading, 13)
                            .padding(.vertical, 4)
                    }

                    // Question / permission card.
                    if session.pending != nil {
                        QuestionCard(session: session, live: live,
                                     onOpenTerminal: onOpenTerminal)
                            .padding(.top, 6)
                    }

                    Color.clear.frame(height: 1).id("bottom")
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(maxHeight: 200)
            .scrollIndicators(.hidden)
            .onAppear { proxy.scrollTo("bottom", anchor: .bottom) }
            .onChange(of: session.last_event_ts) { _ in
                withAnimation(.easeOut(duration: 0.2)) {
                    proxy.scrollTo("bottom", anchor: .bottom)
                }
            }
        }
    }

    // MARK: Composer — send a message straight into this session
    //
    // Only rendered when the server says the session can actually receive one, so
    // there is never a dead input. While a send is in flight the field is
    // disabled and the button becomes a spinner (one message per round-trip);
    // the result shows for a few seconds under the row, then clears.
    @ViewBuilder private var composer: some View {
        let sid = session.session_id
        let busy = live.isSending(sid)
        let ready = !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !busy

        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                TextField("Message this session…", text: $draft)
                    .textFieldStyle(.plain)
                    .font(.system(size: 12))
                    .foregroundStyle(TerminalColors.primaryText)
                    .focused($composerFocused)
                    .disabled(busy)
                    .onSubmit { send() }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(Capsule().fill(Color.white.opacity(0.06)))
                    .overlay(Capsule().stroke(Color.white.opacity(composerFocused ? 0.18 : 0.08), lineWidth: 1))

                if busy {
                    ProgressView().controlSize(.small).colorScheme(.dark)
                        .frame(width: 22, height: 22)
                } else {
                    Button(action: send) {
                        Image(systemName: "arrow.up.circle.fill")
                            .font(.system(size: 18))
                            .foregroundStyle(ready ? TerminalColors.iMessageBlue : Color.white.opacity(0.22))
                            .frame(width: 22, height: 22)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(!ready)
                }
            }
            if let status = live.sendStatus(sid) {
                Text(status)
                    .font(.system(size: 10, weight: .medium).italic())
                    .foregroundStyle(status == "Sent" ? TerminalColors.green : TerminalColors.secondaryText)
                    .lineLimit(1)
            }
        }
        .padding(.top, 8)
    }

    private func send() {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !live.isSending(session.session_id) else { return }
        live.sendMessage(sessionId: session.session_id, text: text)
        draft = ""
        composerFocused = true
    }
}

struct ToolRowView: View {
    let event: RecentEvent
    let accent: Color

    var body: some View {
        // Reference layout: "Name Completed" on the first line, the detail on a
        // second italic dimmed line indented under the name (dot 5 + spacing 8).
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 8) {
                Circle()
                    .fill(event.status == "running" ? accent : TerminalColors.green)
                    .frame(width: 5, height: 5)
                Text(event.tool_name ?? "Tool")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(TerminalColors.primaryText)
                    .lineLimit(1)
                    .layoutPriority(1)
                if event.status != "running" {
                    Text("Completed")
                        .font(.system(size: 12))
                        .foregroundStyle(TerminalColors.secondaryText)
                        .lineLimit(1)
                }
                Spacer(minLength: 0)
            }
            if let detail = event.detail, !detail.isEmpty {
                Text(detail)
                    .font(.system(size: 12).italic())
                    .foregroundStyle(TerminalColors.dimmedText)
                    .lineLimit(1)
                    .padding(.leading, 13)
            }
        }
        .padding(.vertical, 4)
    }
}

// MARK: - Question / permission card (§2c: r8, accent stroke 0.3)

struct QuestionCard: View {
    let session: LiveSession
    @ObservedObject var live: LiveStore
    let onOpenTerminal: () -> Void

    private var pending: Pending? { session.pending }
    private var accent: Color { providerAccent(session) }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if pending?.isQuestion ?? false { questionBody } else { permissionBody }
            controls
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 8).fill(TerminalColors.subtleBackground))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(accent.opacity(0.3), lineWidth: 1))
    }

    @ViewBuilder private var permissionBody: some View {
        if let tool = pending?.payload?.tool_name, !tool.isEmpty {
            Text(tool)
                .font(.system(size: 13, weight: .semibold, design: .monospaced))
                .foregroundStyle(accent)
        }
        if let input = pending?.payload?.tool_input?.pretty, !input.isEmpty {
            ScrollView {
                Text(truncate(input, 300))
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(.white.opacity(0.75))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(maxHeight: 90)
            .padding(8)
            .background(RoundedRectangle(cornerRadius: 6).fill(Color.black.opacity(0.4)))
        }
    }

    @ViewBuilder private var questionBody: some View {
        if let q = pending?.questionText, !q.isEmpty {
            Text(q)
                .font(.system(size: 13))
                .foregroundStyle(TerminalColors.primaryText)
                .fixedSize(horizontal: false, vertical: true)
        } else if let tool = pending?.payload?.tool_name {
            Text(tool)
                .font(.system(size: 13, weight: .semibold, design: .monospaced))
                .foregroundStyle(accent)
        }
        let options = pending?.questionOptions ?? []
        if !options.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(options.enumerated()), id: \.offset) { _, opt in
                    Text("• \(opt)")
                        .font(.system(size: 12))
                        .foregroundStyle(TerminalColors.secondaryText)
                }
            }
        }
    }

    @ViewBuilder private var controls: some View {
        let sid = session.session_id
        let pid = pending?.id ?? sid
        let busy = live.isResponding(pid)
        let result = live.result(pid)
        let hasOptions = !(pending?.questionOptions.isEmpty ?? true)
        let isQuestion = pending?.isQuestion ?? false

        if session.isBridge {
            // §Phase2 cross-surface rule: bridge-tagged sessions are read-only in
            // the notch until Phase 3 ships the outbox rule — no Allow/Deny here.
            // (LiveStore.respond also guards, so this is display + explanation.)
            HStack(spacing: 6) {
                Circle()
                    .fill(TerminalColors.whatsappGreen)
                    .frame(width: 5, height: 5)
                Text("Answer in WhatsApp — read-only here")
                    .font(.system(size: 10, weight: .medium).italic())
                    .foregroundStyle(TerminalColors.secondaryText)
            }
        } else if let result = result {
            HStack(spacing: 6) {
                Image(systemName: result == "sent" ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                    .foregroundStyle(result == "sent" ? TerminalColors.green : TerminalColors.red)
                Text(result == "sent" ? "Sent" : "Already answered / expired")
                    .font(.system(size: 11))
                    .foregroundStyle(TerminalColors.secondaryText)
            }
        } else {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) {
                    if isQuestion && !hasOptions {
                        CardButton(title: "Acknowledge", tint: .notchWorking, disabled: busy) {
                            live.respond(sessionId: sid, pendingId: pid, decision: "ask")
                        }
                        CardButton(title: "Open terminal", tint: .white, filled: false, disabled: false) {
                            onOpenTerminal()
                        }
                    } else {
                        CardButton(title: "Allow", tint: TerminalColors.green, disabled: busy) {
                            live.respond(sessionId: sid, pendingId: pid, decision: "allow")
                        }
                        CardButton(title: "Deny", tint: TerminalColors.red, disabled: busy) {
                            live.respond(sessionId: sid, pendingId: pid, decision: "deny")
                        }
                    }
                    Spacer()
                    if busy { ProgressView().controlSize(.small).colorScheme(.dark) }
                }
                // Hint: 10pt medium italic.
                Text(isQuestion && !hasOptions
                     ? "esc hands the question back to the terminal"
                     : "↩ allow · d deny · esc later")
                    .font(.system(size: 10, weight: .medium).italic())
                    .foregroundStyle(TerminalColors.dimmedText)
            }
        }
    }

    private func truncate(_ s: String, _ n: Int) -> String {
        s.count > n ? String(s.prefix(n)) + "…" : s
    }
}

struct CardButton: View {
    let title: String
    let tint: Color
    var filled: Bool = true
    let disabled: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 11, weight: .bold))
                .foregroundStyle(filled ? Color.black.opacity(0.85) : tint.opacity(0.9))
                .padding(.horizontal, 12).padding(.vertical, 5)
                .background(
                    RoundedRectangle(cornerRadius: 6)
                        .fill(filled ? tint.opacity(0.9) : Color.white.opacity(0.08))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 6)
                        .stroke(filled ? Color.clear : Color.white.opacity(0.2), lineWidth: 1)
                )
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .opacity(disabled ? 0.5 : 1)
    }
}

// MARK: - §2d Shared usage bar (labels 10pt / values 11pt medium)

struct SharedUsageBar: View {
    @ObservedObject var state: AppState
    @ObservedObject var live: LiveStore
    let onTap: () -> Void

    var body: some View {
        let acc = state.activeClaudeAccount
        let pct = activeSessionPercent(state)
        let noUsage = acc?.usage == nil
        let color: Color = pct >= 90 ? TerminalColors.red : (pct >= 70 ? TerminalColors.amber : TerminalColors.green)
        let sessionLimit = acc?.usage?.limits?.first(where: { $0.kind == "session" })

        Button(action: onTap) {
            VStack(spacing: 4) {
                HStack(spacing: 6) {
                    Text(resetCaption(sessionLimit?.resets_at) ?? acc?.displayName ?? "Usage")
                        .font(.system(size: 10))
                        .foregroundStyle(TerminalColors.secondaryText)
                        .lineLimit(1)
                    if !live.connected {
                        // Error state: red at 0.8–0.85.
                        Text("offline")
                            .font(.system(size: 10))
                            .foregroundStyle(TerminalColors.red.opacity(0.85))
                    }
                    Spacer()
                    Text(noUsage ? "—" : "\(pct)%")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(noUsage ? TerminalColors.red.opacity(0.8) : color)
                }
                GeometryReader { g in
                    ZStack(alignment: .leading) {
                        Capsule().fill(Color.white.opacity(0.08))
                        Capsule().fill(color)
                            .frame(width: max(3, g.size.width * CGFloat(min(pct, 100)) / 100))
                    }
                }
                .frame(height: 4)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

// MARK: - 32pt circular chrome button (§2b)

struct PanelHeaderButton: View {
    let system: String
    var active: Bool = false
    /// Compact = 24pt circle / 12pt icon, for the thin chrome strip under the
    /// grass (Mark, 2026-07-20: buttons live in a thin strip, never on grass).
    var compact: Bool = false
    let action: () -> Void

    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            Image(systemName: system)
                .font(.system(size: compact ? 12 : 16, weight: .medium))
                .foregroundStyle(active ? Color.white : Color.white.opacity(0.7))
                .frame(width: compact ? 24 : 32, height: compact ? 24 : 32)
                .background(Circle().fill(hovering ? TerminalColors.hoverBackground
                                                   : TerminalColors.subtleBackground))
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
    }
}

// MARK: - Usage detail sub-view (ring tap / usage-bar tap)

struct UsageDetailView: View {
    @ObservedObject var state: AppState

    var body: some View {
        VStack(spacing: 0) {
            Divider().overlay(Color.white.opacity(0.08))
            HStack {
                Text("Usage")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(TerminalColors.secondaryText)
                Spacer()
            }
            .padding(.top, 8).padding(.bottom, 10).padding(.horizontal, 12)

            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if state.accounts.isEmpty {
                        Text(state.loading ? "Loading…" : "No accounts")
                            .font(.system(size: 12))
                            .foregroundStyle(TerminalColors.dimmedText)
                    }
                    ForEach(state.accounts) { acc in
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(spacing: 6) {
                                Text(acc.displayName)
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundStyle(TerminalColors.primaryText)
                                    .lineLimit(1)
                                if let plan = acc.plan, !plan.isEmpty {
                                    Text(plan)
                                        .font(.system(size: 9, weight: .bold))
                                        .foregroundStyle(TerminalColors.secondaryText)
                                        .padding(.horizontal, 5).padding(.vertical, 1)
                                        .background(Color.white.opacity(0.1))
                                        .clipShape(Capsule())
                                }
                                Spacer()
                                if acc.active {
                                    Image(systemName: "checkmark.circle.fill")
                                        .font(.system(size: 11))
                                        .foregroundStyle(acc.isCodex ? TerminalColors.codexAccent
                                                                     : TerminalColors.claudeOrange)
                                } else if acc.isSwitchable {
                                    // Same one-tap switch as Settings — the two
                                    // lists must never differ in what they can do.
                                    Button("Set active") {
                                        state.activate(acc, migrate: "none")
                                    }
                                    .buttonStyle(.plain)
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundStyle(.white.opacity(0.6))
                                }
                            }
                            if let note = acc.degradedNote {
                                Text(note)
                                    .font(.system(size: 10))
                                    .foregroundStyle(TerminalColors.red.opacity(0.8))
                            } else {
                                ForEach(orderedLimits(acc)) { lim in
                                    UsageDetailBar(label: displayLabel(lim),
                                                   percent: lim.percent ?? 0,
                                                   resets: resetCaption(lim.resets_at))
                                }
                            }
                        }
                    }
                }
                .padding(.horizontal, 12)
                .padding(.bottom, 10)
            }
            .scrollIndicators(.hidden)
            Spacer(minLength: 0)
        }
    }
}

/// §2d type scale: label 10pt, value 11pt medium.
struct UsageDetailBar: View {
    let label: String
    let percent: Int
    var resets: String? = nil

    private var color: Color {
        if percent >= 90 { return TerminalColors.red }
        if percent >= 70 { return TerminalColors.amber }
        return TerminalColors.green
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack {
                Text(label)
                    .font(.system(size: 10))
                    .foregroundStyle(TerminalColors.secondaryText)
                if let r = resets {
                    Text(r)
                        .font(.system(size: 10))
                        .foregroundStyle(TerminalColors.dimmedText)
                }
                Spacer()
                Text("\(percent)%")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(color)
            }
            GeometryReader { g in
                ZStack(alignment: .leading) {
                    Capsule().fill(Color.white.opacity(0.1))
                    Capsule().fill(color)
                        .frame(width: max(3, g.size.width * CGFloat(min(percent, 100)) / 100))
                }
            }
            .frame(height: 4)
        }
    }
}

// MARK: - Settings sub-view (gear) — spec's showingPanelSettings slot.
//
// Hosts the notch settings AND our extra data per Mark's deviation rule:
// multi-account switching (with migration choices), recents, automations,
// dashboard/quit. None of this appears in the main panel.

struct SettingsSubView: View {
    @ObservedObject var controller: NotchController
    @ObservedObject var state: AppState
    @ObservedObject var settings = NotchSettings.shared

    @State private var pendingSwitchId: String? = nil
    @State private var pendingRemoveId: String? = nil

    var body: some View {
        VStack(spacing: 0) {
            Divider().overlay(Color.white.opacity(0.08))
            HStack {
                Text("Settings")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(TerminalColors.secondaryText)
                Spacer()
            }
            .padding(.top, 8).padding(.bottom, 10).padding(.horizontal, 12)

            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    // Notch behaviour.
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Show the pill")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(TerminalColors.dimmedText)
                        Picker("", selection: Binding(
                            get: { settings.visibility },
                            set: { settings.visibility = $0; controller.applyVisibilityChange() }
                        )) {
                            // attentionOnly is dead (nothing self-reveals anymore);
                            // only hover-based auto and always remain.
                            ForEach([NotchVisibility.auto, .always]) { v in
                                Text(v.label).tag(v)
                            }
                        }
                        .pickerStyle(.segmented)
                        .labelsHidden()
                        .colorScheme(.dark)
                    }

                    settingToggle("Sounds + haptics", $settings.soundsEnabled)
                    settingToggle("Compact pill when idle", Binding(
                        get: { settings.hideSpriteWhenIdle },
                        set: { settings.hideSpriteWhenIdle = $0; controller.hitRegionChanged() }
                    ))
                    settingToggle("Start at Login", Binding(
                        get: { state.startAtLogin },
                        set: { state.setStartAtLogin($0) }
                    ))

                    Divider().overlay(Color.white.opacity(0.08))

                    // R9: WhatsApp settings jump — opens the dashboard on the
                    // WhatsApp view (#whatsapp hash; dashboard falls back to
                    // its stored tab until hash routing lands — acceptable v1).
                    Button {
                        if let url = URL(string: Config.base + "/#whatsapp") { NSWorkspace.shared.open(url) }
                    } label: {
                        HStack(spacing: 5) {
                            let wa = state.services.first { $0.name.lowercased().contains("whatsapp") || $0.name.lowercased().contains("bridge") }
                            let unpaired = wa?.health?.loggedOut == true
                            Circle()
                                .fill(unpaired ? TerminalColors.red : TerminalColors.whatsappGreen)
                                .frame(width: 6, height: 6)
                            Text("WhatsApp Settings →")
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(TerminalColors.primaryText)
                            Spacer()
                            Text(wa == nil ? "" : (unpaired ? "NOT PAIRED — tap to fix"
                                                 : (wa?.health?.connected == true ? "linked" : "…")))
                                .font(.system(size: 10, weight: unpaired ? .semibold : .regular, design: .monospaced))
                                .foregroundStyle(unpaired ? TerminalColors.red : TerminalColors.secondaryText)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    Divider().overlay(Color.white.opacity(0.08))

                    // Accounts (multi-account switching — moved here from the
                    // old main panel).
                    Text("Accounts")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(TerminalColors.dimmedText)
                    if state.accounts.isEmpty {
                        Text(state.loading ? "Loading…" : "No accounts")
                            .font(.system(size: 12))
                            .foregroundStyle(TerminalColors.dimmedText)
                    }
                    ForEach(state.accounts) { acc in
                        NotchUsageRow(
                            acc: acc,
                            runningCount: state.runningClaudeCount,
                            confirmingSwitch: pendingSwitchId == acc.id,
                            confirmingRemove: pendingRemoveId == acc.id,
                            onTapSwitch: {
                                // One-tap, no dialog — /login semantics (Mark, 2026-07-23).
                                state.activate(acc, migrate: "none")
                                pendingRemoveId = nil
                            },
                            onSwitch: { migrate in
                                state.activate(acc, migrate: migrate)
                                pendingSwitchId = nil
                            },
                            onCancelSwitch: { pendingSwitchId = nil },
                            onTapRemove: {
                                pendingRemoveId = acc.id
                                pendingSwitchId = nil
                            },
                            onConfirmRemove: {
                                state.remove(acc)
                                pendingRemoveId = nil
                            },
                            onCancelRemove: { pendingRemoveId = nil },
                            onOpenTerminal: { state.openTerminal(acc) },
                            onRelogin: { state.addAccount() }
                        )
                    }
                    Button(state.loginWaiting ? "Waiting for browser sign-in…" : "Add account") {
                        state.addAccount()
                    }
                    .buttonStyle(.plain)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(TerminalColors.claudeOrange)
                    .disabled(state.loginWaiting)

                    if let m = state.migration, (m.active ?? false) || (m.remaining ?? 0) > 0 {
                        HStack(spacing: 6) {
                            ProgressView().controlSize(.small).colorScheme(.dark)
                            let remaining = m.remaining ?? 0
                            let total = m.total ?? 0
                            Text(remaining > 0
                                 ? "Migrating \(remaining) of \(total) session\(total == 1 ? "" : "s")…"
                                 : "Migration complete")
                                .font(.system(size: 10, weight: .medium))
                                .foregroundStyle(Color.notchWorking)
                        }
                    }

                    Divider().overlay(Color.white.opacity(0.08))

                    // Recents (REST history, click-to-resume).
                    let recents = Array(state.sessions.prefix(5))
                    if !recents.isEmpty {
                        Text("Recents")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(TerminalColors.dimmedText)
                        ForEach(recents) { s in
                            RecentRow(session: s) { state.resume(s.id) }
                        }
                        Divider().overlay(Color.white.opacity(0.08))
                    }

                    // Services health glance (Phase 5 — bridge line; dashboard
                    // owns the controls: QR view + restart live there).
                    ForEach(state.services) { svc in
                        Button {
                            if let url = URL(string: Config.base + "/#live") { NSWorkspace.shared.open(url) }
                        } label: {
                            HStack(spacing: 5) {
                                Circle()
                                    .fill(svc.healthTier == 0 ? TerminalColors.whatsappGreen
                                          : svc.healthTier == 1 ? TerminalColors.amber
                                          : TerminalColors.red)
                                    .frame(width: 6, height: 6)
                                Text(svc.displayLabel)
                                    .font(.system(size: 10, design: .monospaced))
                                    .foregroundStyle(TerminalColors.secondaryText)
                                Text("·").foregroundStyle(TerminalColors.dimmedText)
                                Text(svc.stateWord)
                                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                                    .foregroundStyle(svc.healthTier == 0 ? TerminalColors.green
                                                     : svc.healthTier == 1 ? TerminalColors.amber
                                                     : TerminalColors.red)
                                if let pid = svc.launchd?.pid {
                                    Text("·").foregroundStyle(TerminalColors.dimmedText)
                                    Text("pid \(pid)")
                                        .font(.system(size: 10, design: .monospaced))
                                        .foregroundStyle(TerminalColors.dimmedText)
                                }
                                Spacer()
                                Image(systemName: "arrow.up.right")
                                    .font(.system(size: 8))
                                    .foregroundStyle(.white.opacity(0.35))
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }

                    // Automations health glance (dashboard owns controls).
                    if state.automationsTotal > 0 {
                        Button {
                            if let url = URL(string: Config.base + "/#automations") { NSWorkspace.shared.open(url) }
                        } label: {
                            HStack(spacing: 5) {
                                Image(systemName: "gearshape.2")
                                    .font(.system(size: 9))
                                    .foregroundStyle(.white.opacity(0.45))
                                Text("\(state.automationsTotal) automations")
                                    .font(.system(size: 10, design: .monospaced))
                                    .foregroundStyle(TerminalColors.secondaryText)
                                Text("·").foregroundStyle(TerminalColors.dimmedText)
                                Text("\(state.automationsRunning) running")
                                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                                    .foregroundStyle(TerminalColors.green)
                                if state.automationsFailed > 0 {
                                    Text("·").foregroundStyle(TerminalColors.dimmedText)
                                    Text("\(state.automationsFailed) failed")
                                        .font(.system(size: 10, weight: .semibold, design: .monospaced))
                                        .foregroundStyle(TerminalColors.red)
                                }
                                Spacer()
                                Image(systemName: "arrow.up.right")
                                    .font(.system(size: 8))
                                    .foregroundStyle(.white.opacity(0.35))
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }

                    HStack(spacing: 16) {
                        Button("Open Dashboard") {
                            if let url = URL(string: Config.base) { NSWorkspace.shared.open(url) }
                        }
                        .buttonStyle(.plain)
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(TerminalColors.claudeOrange)

                        Button("Quit AI Ops") { NSApplication.shared.terminate(nil) }
                            .buttonStyle(.plain)
                            .font(.system(size: 11))
                            .foregroundStyle(TerminalColors.secondaryText)
                    }
                    .padding(.top, 2)
                }
                .padding(.horizontal, 12)
                .padding(.bottom, 10)
            }
            .scrollIndicators(.hidden)
        }
    }

    @ViewBuilder private func settingToggle(_ label: String, _ binding: Binding<Bool>) -> some View {
        Toggle(label, isOn: binding)
            .toggleStyle(.switch)
            .controlSize(.mini)
            .font(.system(size: 11))
            .foregroundStyle(TerminalColors.primaryText)
            .colorScheme(.dark)
    }
}

// MARK: - Recent session row (REST history, click-to-resume — settings sub-view)

struct RecentRow: View {
    let session: Session
    let onTap: () -> Void

    private var subtitle: String {
        var parts: [String] = []
        let proj = session.projectBasename
        if !proj.isEmpty { parts.append(proj) }
        let rel = relativePast(session.lastTimestamp)
        if !rel.isEmpty { parts.append(rel) }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        Button(action: onTap) {
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 5) {
                        Text(session.title ?? "Untitled")
                            .font(.system(size: 12)).foregroundStyle(.white.opacity(0.85))
                            .lineLimit(1)
                        if let tag = session.accountTag {
                            Text(tag)
                                .font(.system(size: 8, weight: .bold))
                                .foregroundStyle(Color.notchWorking)
                                .padding(.horizontal, 5).padding(.vertical, 1)
                                .background(Color.notchWorking.opacity(0.16))
                                .clipShape(Capsule())
                        }
                    }
                    if !subtitle.isEmpty {
                        Text(subtitle)
                            .font(.system(size: 10, design: .monospaced))
                            .foregroundStyle(.white.opacity(0.4)).lineLimit(1)
                    }
                }
                Spacer()
                Image(systemName: "arrow.right")
                    .font(.system(size: 11)).foregroundStyle(.white.opacity(0.3))
            }
            .padding(.vertical, 4)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

// MARK: - Account row (settings sub-view: set-active / migrate / remove)

struct NotchUsageRow: View {
    let acc: Account
    let runningCount: Int
    let confirmingSwitch: Bool
    let confirmingRemove: Bool
    let onTapSwitch: () -> Void
    let onSwitch: (String) -> Void          // migrate: "idle" | "now" | "none"
    let onCancelSwitch: () -> Void
    let onTapRemove: () -> Void
    let onConfirmRemove: () -> Void
    let onCancelRemove: () -> Void
    let onOpenTerminal: () -> Void
    let onRelogin: () -> Void

    private var needsRelogin: Bool { acc.status == "needs_refresh" }

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 6) {
                Text(acc.isCodex ? "◇" : "✦")
                    .font(.system(size: 11))
                    .foregroundStyle(acc.isCodex ? TerminalColors.codexAccent : TerminalColors.claudeOrange)
                Text(acc.displayName)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(.white.opacity(0.9))
                    .lineLimit(1)
                if let plan = acc.plan, !plan.isEmpty {
                    Text(plan)
                        .font(.system(size: 9, weight: .bold))
                        .foregroundStyle(.white.opacity(0.55))
                        .padding(.horizontal, 5).padding(.vertical, 1)
                        .background(Color.white.opacity(0.1))
                        .clipShape(Capsule())
                }
                Spacer()
                trailingControl
            }

            if needsRelogin {
                // The whole line is a tap target — clicking the expired text
                // does what everyone expects: starts the re-login.
                Button(action: onRelogin) {
                    Text("Session expired — tap to re-add")
                        .font(.system(size: 10)).foregroundStyle(Color.notchNeedsYou.opacity(0.9))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            } else if let note = acc.degradedNote {
                Text(note).font(.system(size: 10)).foregroundStyle(.white.opacity(0.45))
            } else {
                ForEach(orderedLimits(acc)) { lim in
                    UsageDetailBar(label: displayLabel(lim), percent: lim.percent ?? 0)
                }
            }

            if confirmingSwitch { switchConfirm }
            if confirmingRemove { removeConfirm }
        }
        .padding(.vertical, 4)
        .opacity(needsRelogin ? 0.85 : 1)
    }

    @ViewBuilder private var trailingControl: some View {
        HStack(spacing: 8) {
            // Re-login shows for ANY expired account — including the active one
            // (the active row previously showed only the checkmark, leaving no
            // way to re-add it from here; Mark, 2026-07-20).
            if needsRelogin {
                Button("Re-login", action: onRelogin)
                    .buttonStyle(.plain)
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(Color.notchNeedsYou)
                    .padding(.horizontal, 8).padding(.vertical, 3)
                    .background(Capsule().fill(Color.notchNeedsYou.opacity(0.16)))
            }
            if acc.active {
                Image(systemName: "checkmark.circle.fill")
                    .font(.system(size: 12))
                    .foregroundStyle(acc.isCodex ? TerminalColors.codexAccent : TerminalColors.claudeOrange)
            } else if acc.isSwitchable && !needsRelogin {
                Button("Set active", action: onTapSwitch)
                    .buttonStyle(.plain)
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(.white.opacity(0.6))
            }
            if !acc.isCodex && acc.isSwitchable {
                Button(action: onOpenTerminal) {
                    Image(systemName: "terminal").font(.system(size: 11))
                        .foregroundStyle(.white.opacity(0.45))
                }
                .buttonStyle(.plain)
                .help("Open a new terminal signed in as this account")
            }
            if !acc.active {
                Button(action: onTapRemove) {
                    Image(systemName: "trash").font(.system(size: 11))
                        .foregroundStyle(.white.opacity(0.45))
                }
                .buttonStyle(.plain)
                .help("Remove this account")
            }
        }
    }

    @ViewBuilder private var switchConfirm: some View {
        VStack(alignment: .leading, spacing: 8) {
            if acc.isCodex || runningCount == 0 {
                Text("Switch to \(acc.displayName)? \(acc.isCodex ? "Codex" : "Claude Code") uses it for new sessions; running sessions keep theirs until restarted.")
                    .font(.system(size: 10)).foregroundStyle(.white.opacity(0.6))
                    .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 10) {
                    Button("Switch") { onSwitch("none") }
                        .buttonStyle(.plain).font(.system(size: 11, weight: .bold))
                        .foregroundStyle(Color.notchWorking)
                    Button("Cancel", action: onCancelSwitch)
                        .buttonStyle(.plain).font(.system(size: 11))
                        .foregroundStyle(.white.opacity(0.5))
                    Spacer()
                }
            } else {
                Text("Switch to \(acc.displayName)? \(runningCount) running session\(runningCount == 1 ? "" : "s") on the current account:")
                    .font(.system(size: 10)).foregroundStyle(.white.opacity(0.6))
                    .fixedSize(horizontal: false, vertical: true)
                choiceButton(
                    title: "Switch, migrate running when idle",
                    subtitle: "Resumes each session on the new account once it stops working (recommended).",
                    emphasized: true
                ) { onSwitch("idle") }
                choiceButton(
                    title: "Switch + restart running NOW",
                    subtitle: "Cancels active runs immediately, then resumes them on the new account.",
                    emphasized: false
                ) { onSwitch("now") }
                choiceButton(
                    title: "Switch, leave running on old account",
                    subtitle: "Only new sessions use the switched account.",
                    emphasized: false
                ) { onSwitch("none") }
                HStack {
                    Button("Cancel", action: onCancelSwitch)
                        .buttonStyle(.plain).font(.system(size: 11)).foregroundStyle(.white.opacity(0.5))
                    Spacer()
                }
            }
        }
        .padding(8)
        .background(RoundedRectangle(cornerRadius: 6).fill(Color.white.opacity(0.05)))
        .overlay(RoundedRectangle(cornerRadius: 6).stroke(Color.white.opacity(0.1), lineWidth: 1))
    }

    @ViewBuilder private func choiceButton(
        title: String, subtitle: String, emphasized: Bool, action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 1) {
                Text(title)
                    .font(.system(size: 11, weight: emphasized ? .bold : .semibold))
                    .foregroundStyle(emphasized ? Color.notchWorking : .white.opacity(0.85))
                Text(subtitle)
                    .font(.system(size: 9)).foregroundStyle(.white.opacity(0.45))
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 4).padding(.horizontal, 6)
            .background(RoundedRectangle(cornerRadius: 5).fill(emphasized ? Color.notchWorking.opacity(0.12) : Color.clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder private var removeConfirm: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Remove \(acc.displayName)? This deletes the stored credentials for this account.")
                .font(.system(size: 10)).foregroundStyle(.white.opacity(0.6))
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 10) {
                Button("Remove", action: onConfirmRemove)
                    .buttonStyle(.plain).font(.system(size: 11, weight: .bold))
                    .foregroundStyle(TerminalColors.red)
                Button("Cancel", action: onCancelRemove)
                    .buttonStyle(.plain).font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.white.opacity(0.5))
                Spacer()
            }
        }
        .padding(8)
        .background(RoundedRectangle(cornerRadius: 6).fill(Color.white.opacity(0.05)))
        .overlay(RoundedRectangle(cornerRadius: 6).stroke(TerminalColors.red.opacity(0.3), lineWidth: 1))
    }
}

// MARK: - Help sub-view (Mark, 2026-07-20: "a ? thing to explain how things work")

struct HelpSubView: View {
    var body: some View {
        ScrollView(showsIndicators: false) {
            VStack(alignment: .leading, spacing: 14) {
                helpSection("The robot", """
                Appears right of the notch only while agent sessions are running. \
                Click it (or the notch) to open this island. Nothing ever appears \
                or expands on its own — click to open, click outside or ✕ to close.
                """)
                helpSection("Tabs", """
                One tab per live session. Dot colors: blue working, amber needs \
                you, green done. WhatsApp-green tabs are bridge chats — tasks you \
                sent from WhatsApp.
                """)
                helpSection("Permission cards", """
                A session asking to run something shows Allow/Deny here only while \
                this island is open in front of you. Island closed → your terminal \
                prompts normally, nothing is held or hidden. esc = leave it for \
                the terminal.
                """)
                helpSection("Accounts & login", """
                ONE login for everything: gear → Re-login opens the browser; after \
                that, terminals, WhatsApp tasks, and background agents all use the \
                same account. Switch accounts in the gear. Usage bar at the bottom \
                shows the active account's session limit.
                """)
                helpSection("WhatsApp bridge", """
                Runs under AI Ops — no separate app or icon. Message @computer on \
                WhatsApp; tasks appear here as green-dot sessions. QR pairing, \
                restart, and alerts live in the Dashboard.
                """)
                helpSection("Dashboard", """
                Open Dashboard (gear or right-click menu) → 127.0.0.1:8934. Deep \
                management: services health, automations, MCP servers, skills, \
                full session history and transcripts.
                """)
                helpSection("Quit / start at login", """
                Right-click the notch area → Quit or Start at Login. Quitting AI \
                Ops also stops the WhatsApp bridge it supervises.
                """)
            }
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 12)
    }

    @ViewBuilder private func helpSection(_ title: String, _ body: String) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(TerminalColors.secondaryText)
            Text(body)
                .font(.system(size: 12))
                .foregroundStyle(.white.opacity(0.75))
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}
