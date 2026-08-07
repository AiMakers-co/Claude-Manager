// PixelArt.swift — ORIGINAL pixel-art assets for AI Ops (MIT).
//
// Everything in this file is authored from scratch in code: an original
// rounded-square robot critter ("Clank") in AI Makers terracotta with a
// diamond chest marking, a code-drawn pastel grass tile, and the motion
// motion modifiers are authored here directly (sizes/motion only — zero art
// copied from anywhere).
//
// API surface:
//   PixelArt.parse([String]) -> [[Int]]         string rows -> pixel grid
//   PixelSpriteView(grid:palette:size:)         crisp integer-scaled renderer
//   CritterState  (.idle .working .waiting .compacting .sob .waving)
//   CritterVariant (.claude terracotta / .codex indigo)
//   CritterSprites.frames(for:) / .frame(for:at:)
//   CritterMotion.transform(state:time:seed:amplitude:)
//   CritterView(state:variant:size:seed:)       animated, 8fps TimelineView
//   PixelGrassTexture / PixelGrassView(tile:)   tiling pastel grass field

import SwiftUI

// MARK: - Grid parsing

enum PixelArt {
    /// Parse rows of characters into a pixel grid.
    /// '.' or '0' = transparent, '1'...'9' = palette index.
    static func parse(_ rows: [String]) -> [[Int]] {
        rows.map { row in
            row.map { ch -> Int in
                if let v = ch.wholeNumberValue, v > 0 { return v }
                return 0
            }
        }
    }
}

// MARK: - Renderer

/// Draws a [[Int]] pixel grid with crisp square pixels.
/// Integer scaling (16 logical px -> 32pt ear sprite = 2pt/px, 64pt grass
/// sprite = 4pt/px), antialiasing off, interpolation .none — no smearing.
struct PixelSpriteView: View {
    let grid: [[Int]]
    let palette: [Color]
    let size: CGFloat

    var body: some View {
        Canvas(opaque: false, rendersAsynchronously: false) { context, canvasSize in
            let rows = grid.count
            let cols = grid.first?.count ?? 0
            guard rows > 0, cols > 0 else { return }
            // Integer pixel scale so edges land on point boundaries.
            let px = max(1, (min(canvasSize.width, canvasSize.height) / CGFloat(max(rows, cols))).rounded(.down))
            let originX = ((canvasSize.width - px * CGFloat(cols)) / 2).rounded(.down)
            let originY = ((canvasSize.height - px * CGFloat(rows)) / 2).rounded(.down)
            context.withCGContext { cg in
                cg.interpolationQuality = .none
                cg.setShouldAntialias(false)
                for (y, row) in grid.enumerated() {
                    for (x, idx) in row.enumerated() where idx > 0 && idx < palette.count {
                        cg.setFillColor(NSColor(palette[idx]).cgColor)
                        cg.fill(CGRect(x: originX + CGFloat(x) * px,
                                       y: originY + CGFloat(y) * px,
                                       width: px, height: px))
                    }
                }
            }
        }
        .frame(width: size, height: size)
    }
}

// MARK: - Critter states & palettes

enum CritterState: String {
    case idle, working, waiting, compacting, sob, waving
}

/// Palette indices (shared by both variants):
///   0 clear · 1 body base · 2 dark outline/legs · 3 white (eyes)
///   4 diamond marking (cream) · 5 body shade (reserved) · 6 tear blue
enum CritterVariant {
    case claude   // AI Makers terracotta
    case codex    // indigo recolor

    var palette: [Color] {
        switch self {
        case .claude:
            return [
                .clear,
                Color(red: 0.85, green: 0.47, blue: 0.34),   // 1 base terracotta
                Color(red: 0.52, green: 0.24, blue: 0.14),   // 2 dark outline
                Color(red: 0.98, green: 0.98, blue: 0.96),   // 3 white eyes
                Color(red: 0.99, green: 0.93, blue: 0.85),   // 4 diamond cream
                Color(red: 0.80, green: 0.41, blue: 0.28),   // 5 shade
                Color(red: 0.55, green: 0.78, blue: 0.95),   // 6 tear
            ]
        case .codex:
            return [
                .clear,
                Color(red: 0.40, green: 0.435, blue: 0.945), // 1 base indigo
                Color(red: 0.20, green: 0.22, blue: 0.58),   // 2 dark outline
                Color(red: 0.98, green: 0.98, blue: 0.96),   // 3 white eyes
                Color(red: 0.87, green: 0.89, blue: 1.00),   // 4 diamond pale
                Color(red: 0.34, green: 0.36, blue: 0.84),   // 5 shade
                Color(red: 0.55, green: 0.78, blue: 0.95),   // 6 tear
            ]
        }
    }
}

// MARK: - Critter frames (all original, authored as code arrays)

enum CritterSprites {
    // Rounded-square robot, 12px wide body, white 2×2 eyes, cream diamond
    // chest marking, two tiny legs. 16×16 logical canvas.

    static let idle: [[[Int]]] = [
        PixelArt.parse([   // frame 0 — eyes open
            "................",
            "................",
            "...2222222222...",
            "..211111111112..",
            "..213311133112..",
            "..213311133112..",
            "..211111111112..",
            "..211114411112..",
            "..211144441112..",
            "..211114411112..",
            "..211111111112..",
            "..211111111112..",
            "...2222222222...",
            "....22....22....",
            "....22....22....",
            "................",
        ]),
        PixelArt.parse([   // frame 1 — blink
            "................",
            "................",
            "...2222222222...",
            "..211111111112..",
            "..211111111112..",
            "..212211122112..",
            "..211111111112..",
            "..211114411112..",
            "..211144441112..",
            "..211114411112..",
            "..211111111112..",
            "..211111111112..",
            "...2222222222...",
            "....22....22....",
            "....22....22....",
            "................",
        ]),
    ]

    /// 4-frame leg shuffle. Body identical to idle frame 0; legs step.
    static let working: [[[Int]]] = {
        let body = Array(idle[0][0...12])
        let legSets: [[String]] = [
            ["....22....22....", "....22....22...."],   // both planted
            ["...22.....22....", "...22.....22...."],   // left leg steps out
            ["....22....22....", "....22....22...."],   // both planted
            ["....22.....22...", "....22.....22..."],   // right leg steps out
        ]
        return legSets.map { legs in
            body + PixelArt.parse(legs) + [Array(repeating: 0, count: 16)]
        }
    }()

    static let waiting: [[[Int]]] = [
        PixelArt.parse([   // frame 0 — eyes raised (looking up)
            "................",
            "................",
            "...2222222222...",
            "..213311133112..",
            "..213311133112..",
            "..211111111112..",
            "..211111111112..",
            "..211114411112..",
            "..211144441112..",
            "..211114411112..",
            "..211111111112..",
            "..211111111112..",
            "...2222222222...",
            "....22....22....",
            "....22....22....",
            "................",
        ]),
        PixelArt.parse([   // frame 1 — glance up-right
            "................",
            "................",
            "...2222222222...",
            "..211331113312..",
            "..211331113312..",
            "..211111111112..",
            "..211111111112..",
            "..211114411112..",
            "..211144441112..",
            "..211114411112..",
            "..211111111112..",
            "..211111111112..",
            "...2222222222...",
            "....22....22....",
            "....22....22....",
            "................",
        ]),
    ]

    static let compacting: [[[Int]]] = [
        idle[0],           // frame 0 — full height
        PixelArt.parse([   // frame 1 — squashed one row, wider
            "................",
            "................",
            "................",
            "..222222222222..",
            ".21111111111112.",
            ".21133111133112.",
            ".21111111111112.",
            ".21111144111112.",
            ".21111444411112.",
            ".21111144111112.",
            ".21111111111112.",
            ".21111111111112.",
            "..222222222222..",
            "....22....22....",
            "....22....22....",
            "................",
        ]),
        PixelArt.parse([   // frame 2 — deep squash, squint, legs splayed
            "................",
            "................",
            "................",
            "................",
            "................",
            "................",
            ".22222222222222.",
            ".21111111111112.",
            ".21122111122112.",
            ".21111444411112.",
            ".21111111111112.",
            ".21111111111112.",
            ".22222222222222.",
            "...22......22...",
            "...22......22...",
            "................",
        ]),
    ]

    static let sob: [[[Int]]] = [
        PixelArt.parse([   // frame 0 — eyes shut, tears at cheeks
            "................",
            "................",
            "...2222222222...",
            "..211111111112..",
            "..211111111112..",
            "..212211122112..",
            "..216111116112..",
            "..211114411112..",
            "..211144441112..",
            "..211114411112..",
            "..211111111112..",
            "..211111111112..",
            "...2222222222...",
            "....22....22....",
            "....22....22....",
            "................",
        ]),
        PixelArt.parse([   // frame 1 — tears slide down, drops falling
            "................",
            "................",
            "...2222222222...",
            "..211111111112..",
            "..211111111112..",
            "..212211122112..",
            "..211111111112..",
            "..216114416112..",
            "..211144441112..",
            "..211114411112..",
            "..211111111112..",
            "..211111111112..",
            "...2222222222...",
            "..6.22....22.6..",
            "....22....22....",
            "................",
        ]),
    ]

    /// 4-frame wave: arm out → mid → straight up → mid.
    static let waving: [[[Int]]] = [
        PixelArt.parse([   // frame 0 — arm out sideways
            "................",
            "................",
            "...2222222222...",
            "..211111111112..",
            "..213311133112..",
            "..213311133112..",
            "..21111111111211",
            "..211114411112..",
            "..211144441112..",
            "..211114411112..",
            "..211111111112..",
            "..211111111112..",
            "...2222222222...",
            "....22....22....",
            "....22....22....",
            "................",
        ]),
        PixelArt.parse([   // frame 1 — arm mid, bent up
            "................",
            "................",
            "...2222222222...",
            "..211111111112..",
            "..213311133112.1",
            "..2133111331121.",
            "..2111111111121.",
            "..211114411112..",
            "..211144441112..",
            "..211114411112..",
            "..211111111112..",
            "..211111111112..",
            "...2222222222...",
            "....22....22....",
            "....22....22....",
            "................",
        ]),
        PixelArt.parse([   // frame 2 — arm straight up
            "................",
            "................",
            "...2222222222.1.",
            "..2111111111121.",
            "..2133111331121.",
            "..2133111331121.",
            "..2111111111121.",
            "..211114411112..",
            "..211144441112..",
            "..211114411112..",
            "..211111111112..",
            "..211111111112..",
            "...2222222222...",
            "....22....22....",
            "....22....22....",
            "................",
        ]),
        PixelArt.parse([   // frame 3 — arm mid again (down-swing)
            "................",
            "................",
            "...2222222222...",
            "..211111111112..",
            "..213311133112.1",
            "..2133111331121.",
            "..2111111111121.",
            "..211114411112..",
            "..211144441112..",
            "..211114411112..",
            "..211111111112..",
            "..211111111112..",
            "...2222222222...",
            "....22....22....",
            "....22....22....",
            "................",
        ]),
    ]

    static func frames(for state: CritterState) -> [[[Int]]] {
        switch state {
        case .idle:       return idle
        case .working:    return working
        case .waiting:    return waiting
        case .compacting: return compacting
        case .sob:        return sob
        case .waving:     return waving
        }
    }

    /// Frame for a state at time `t` (seconds; include the phase offset).
    static func frame(for state: CritterState, at t: Double) -> [[Int]] {
        switch state {
        case .idle:
            // Occasional blink: ~every 3.2s for 0.14s.
            let cycle = t.truncatingRemainder(dividingBy: 3.2)
            return cycle < 0.14 ? idle[1] : idle[0]
        case .working:
            return working[Int(t / 0.14) % 4]
        case .waiting:
            return waiting[Int(t / 0.6) % 2]
        case .compacting:
            let seq = [0, 1, 2, 1]
            return compacting[seq[Int(t / 0.18) % 4]]
        case .sob:
            return sob[Int(t / 0.35) % 2]
        case .waving:
            let seq = [0, 1, 2, 1]
            return waving[seq[Int(t / 0.15) % 4]]
        }
    }
}

// MARK: - Motion (spec §2a: sway sine 2s period anchored bottom,
//         bob 1.5 working / 1.0 else, sob tremble 0.3, 30fps)

struct CritterMotion {
    var rotationDegrees: Double   // sway, apply anchored .bottom
    var yOffset: Double           // bob
    var xOffset: Double           // sob tremble

    static func phase(seed: Int) -> Double {
        Double(abs(seed) % 997) / 997.0 * 2.0 * .pi
    }

    static func transform(state: CritterState, time: Double, seed: Int,
                          swayAmplitude: Double = 2.0) -> CritterMotion {
        let p = phase(seed: seed)
        let t = time + p
        // Sway: sine, 2s period, anchored bottom.
        let sway = swayAmplitude * sin(t * 2.0 * .pi / 2.0 + p)
        // Bob: 1.5 amplitude working, 1.0 otherwise.
        let bobAmp = state == .working ? 1.5 : 1.0
        let bobPeriod = state == .working ? 0.6 : 1.4
        let bob = -abs(sin(t * .pi / bobPeriod)) * bobAmp
        // Sob tremble: fast ±0.3 x jitter, sob only.
        let tremble = state == .sob ? 0.3 * sin(t * 2.0 * .pi * 9.0 + p) : 0.0
        return CritterMotion(rotationDegrees: sway, yOffset: bob, xOffset: tremble)
    }
}

extension View {
    /// Sway sine anchored bottom (spec §2a).
    func pixelSway(_ degrees: Double) -> some View {
        rotationEffect(.degrees(degrees), anchor: .bottom)
    }
    /// Bob + tremble offsets (spec §2a).
    func pixelBob(x: Double, y: Double) -> some View {
        offset(x: x, y: y)
    }
}

// MARK: - Animated critter

/// Animated critter: 32pt in the collapsed pill ("ear"), 64pt on the grass.
/// `seed` desynchronises multiple instances (per-session phase offset).
struct CritterView: View {
    var state: CritterState = .idle
    var variant: CritterVariant = .claude
    var size: CGFloat = 32
    var seed: Int = 0

    var body: some View {
        // 8fps, not 30: a 2-frame pixel bob reads identically, and every tick
        // forces WindowServer to recomposite this always-on-top strip. At 30fps
        // the app burned ~22% CPU (+~25% WindowServer) and starved the HID
        // event path under load — sticky Caps Lock LED (Mark, 2026-07-23).
        TimelineView(.animation(minimumInterval: 1.0 / 8.0)) { timeline in
            let t = timeline.date.timeIntervalSinceReferenceDate + CritterMotion.phase(seed: seed)
            let m = CritterMotion.transform(state: state, time: timeline.date.timeIntervalSinceReferenceDate, seed: seed)
            PixelSpriteView(grid: CritterSprites.frame(for: state, at: t),
                            palette: variant.palette,
                            size: size)
                .pixelSway(m.rotationDegrees)
                .pixelBob(x: m.xOffset, y: m.yOffset)
        }
        .frame(width: size, height: size)
    }
}

// MARK: - Grass (original code-drawn tile — palette cue only: light sage field)

enum PixelGrassTexture {
    static let cols = 16

    /// 0 = base sage, 1 = darker dither, 2 = lighter blade.
    static let palette: [Color] = [
        Color(red: 0.58, green: 0.80, blue: 0.60),   // base light sage
        Color(red: 0.53, green: 0.75, blue: 0.55),   // dither dark
        Color(red: 0.70, green: 0.88, blue: 0.68),   // blade light
    ]

    /// Deterministic 16×16 tile: two-green dither + occasional blade pixels.
    static let tile: [[Int]] = {
        func hash(_ x: Int, _ y: Int) -> Int {
            var v = x &* 374761393 &+ y &* 668265263
            v = (v ^ (v >> 13)) &* 1274126177
            return (v ^ (v >> 16)) & 0x7fffffff
        }
        return (0..<cols).map { y in
            (0..<cols).map { x in
                let h = hash(x, y)
                if h % 29 == 0 { return 2 }        // sparse lighter blades
                if h % 7 < 2 { return 1 }          // ~28% darker dither
                return 0
            }
        }
    }()
}

/// Flat pastel pixel grass, tiling any width/height. 80pt logical tile
/// (5pt per pixel) per spec §2a. ImagePaint-equivalent: fills its frame.
struct PixelGrassView: View {
    var tile: CGFloat = 80

    var body: some View {
        Canvas(opaque: true, rendersAsynchronously: false) { context, size in
            let px = tile / CGFloat(PixelGrassTexture.cols)
            let nx = Int((size.width / px).rounded(.up))
            let ny = Int((size.height / px).rounded(.up))
            context.withCGContext { cg in
                cg.interpolationQuality = .none
                cg.setShouldAntialias(false)
                let colors = PixelGrassTexture.palette.map { NSColor($0).cgColor }
                // Base flood, then only non-base pixels.
                cg.setFillColor(colors[0])
                cg.fill(CGRect(origin: .zero, size: size))
                for y in 0..<ny {
                    for x in 0..<nx {
                        let idx = PixelGrassTexture.tile[y % PixelGrassTexture.cols][x % PixelGrassTexture.cols]
                        guard idx != 0 else { continue }
                        cg.setFillColor(colors[idx])
                        cg.fill(CGRect(x: CGFloat(x) * px, y: CGFloat(y) * px, width: px, height: px))
                    }
                }
            }
        }
    }
}

// MARK: - Preview

#Preview("PixelArt") {
    VStack(spacing: 12) {
        PixelGrassView()
            .frame(width: 488, height: 100)
            .overlay(alignment: .bottom) {
                HStack(spacing: 18) {
                    CritterView(state: .idle, size: 64, seed: 1)
                    CritterView(state: .working, size: 64, seed: 2)
                    CritterView(state: .waving, variant: .codex, size: 64, seed: 3)
                }
            }
        HStack(spacing: 14) {
            CritterView(state: .waiting, size: 32, seed: 4)
            CritterView(state: .compacting, size: 32, seed: 5)
            CritterView(state: .sob, size: 32, seed: 6)
        }
        .padding(8)
        .background(Color.black)
    }
    .padding()
}
