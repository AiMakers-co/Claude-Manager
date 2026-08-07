import AppKit
import CoreGraphics

// MARK: - Notch geometry (pure math)
//
// Where the notch is, how big the collapsed pill and expanded panel are, and
// the optional exact hardware bezel curve. No windows, no state — just numbers
// derived from the target NSScreen. Single source of truth for every layout
// constant so the window controller and the SwiftUI views never disagree.
//
// Clean-room: every constant below was derived and written from scratch. No
// reference-app code was consulted.

struct NotchGeometry {

    // MARK: Layout constants

    /// Fallback pill for displays with no hardware notch (safeAreaInsets.top == 0).
    static let fallbackPill = CGSize(width: 220, height: 36)
    /// Expanded island: width 450 + 19×2 = 488,
    /// TOTAL height 450 measured from the screen's top edge (includes the notch).
    static let expandedWidth: CGFloat = 488
    static let expandedTotalHeight: CGFloat = 450
    /// Hover growth: +7.5pt horizontal per side, +5pt bottom.
    static let hoverGrowX: CGFloat = 7.5
    static let hoverGrowY: CGFloat = 5
    /// Slack around the panel inside the host window (shadow room + a generous
    /// click-through border). The window is fixed-size; expand/collapse happens
    /// inside it, so hit-testing punches through everything outside the active
    /// rect.
    static let containerMargin: CGFloat = 44

    // MARK: Resolved values

    let screen: NSScreen
    let hasNotch: Bool
    /// Physical notch size on a notched display, else the fallback pill size.
    let notchSize: CGSize
    /// Exact hardware silhouette (local coords, origin top-left, Y increasing
    /// downward) when the private bezel API yields a valid curve; nil otherwise.
    let bezel: CGPath?

    init(screen: NSScreen) {
        self.screen = screen
        let inset = screen.safeAreaInsets.top
        if inset > 0 {
            let width = NotchGeometry.hardwareNotchWidth(screen)
            let menuBar = screen.frame.maxY - screen.visibleFrame.maxY
            let height = max(inset, menuBar)
            self.hasNotch = true
            self.notchSize = CGSize(width: width, height: height)
            self.bezel = NotchGeometry.extractBezel(screen, notchWidth: width, notchHeight: height)
        } else {
            self.hasNotch = false
            self.notchSize = NotchGeometry.fallbackPill
            self.bezel = nil
        }
    }

    // MARK: Screen selection

    /// Prefer the built-in display (which carries the notch), else the main
    /// screen, else the first available. Returns nil only with no screens.
    static func builtInOrMain() -> NSScreen? {
        NSScreen.screens.first(where: isBuiltIn) ?? NSScreen.main ?? NSScreen.screens.first
    }

    static func isBuiltIn(_ screen: NSScreen) -> Bool {
        guard let num = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID
        else { return false }
        return CGDisplayIsBuiltin(num) != 0
    }

    /// Notch width = full display width minus the two menu-bar aux areas, plus a
    /// +4 correction: AppKit's aux areas overlap the physical cutout by ~2pt per
    /// side, so the raw subtraction under-reports the notch (185 vs the true
    /// 189pt on this Mac — verified by on-screen pixel measurement 2026-07-19;
    /// without the correction the pill renders 230pt instead of the contract's
    /// 234pt (§1: notchWidth + 45)).
    static func hardwareNotchWidth(_ screen: NSScreen) -> CGFloat {
        let left = screen.auxiliaryTopLeftArea?.width ?? 0
        let right = screen.auxiliaryTopRightArea?.width ?? 0
        return max(120, screen.frame.width - left - right + 4)
    }

    // MARK: Derived frames

    /// Ear width flanking the physical notch. Contract §1: `max(0, notchHeight −
    /// 12) + 24` → 45pt on this Mac. Added ONCE to the total pill width (NOT per
    /// side): total = notchWidth + sideSlot = 234pt here.
    var sideSlot: CGFloat { max(0, notchSize.height - 12) + 24 }

    /// Collapsed pill size (§1): `notchWidth + sideSlot` — sideSlot ONCE.
    var collapsedSize: CGSize {
        let centre = hasNotch ? notchSize.width : NotchGeometry.fallbackPill.width - sideSlot
        return CGSize(width: centre + sideSlot, height: notchSize.height)
    }

    /// Compact-idle width (§1): `notchWidth + 16` — only used when the
    /// hide-sprite-when-idle setting is ON and there are 0 live sessions.
    var compactIdleSize: CGSize {
        let centre = hasNotch ? notchSize.width : NotchGeometry.fallbackPill.width - sideSlot
        return CGSize(width: centre + 16, height: notchSize.height)
    }

    /// Fixed host-window frame in screen coordinates (Y up). Sized to the widest
    /// of pill/panel plus margin; pinned top-centre on the target screen.
    var windowFrame: CGRect {
        let width = max(collapsedSize.width + NotchGeometry.hoverGrowX * 2,
                        NotchGeometry.expandedWidth) + NotchGeometry.containerMargin * 2
        let height = NotchGeometry.expandedTotalHeight + NotchGeometry.containerMargin
        let x = screen.frame.midX - width / 2
        let y = screen.frame.maxY - height
        return CGRect(x: x, y: y, width: width, height: height)
    }

    /// The collapsed interactive rect inside the (flipped, top-left origin)
    /// container view. Grows by the hover bulge (7.5/side, 5 bottom) when hovered.
    func collapsedRect(hovered: Bool, compact: Bool = false) -> CGRect {
        let base = compact ? compactIdleSize : collapsedSize
        let width = base.width + (hovered ? NotchGeometry.hoverGrowX * 2 : 0)
        let height = base.height + (hovered ? NotchGeometry.hoverGrowY : 0)
        let x = (windowFrame.width - width) / 2
        return CGRect(x: x, y: 0, width: width, height: height)
    }

    // MARK: Robot badge (Mark's final collapsed design, 2026-07-19)
    //
    // The ONLY thing ever visible while not expanded: a little robot sitting
    // just right of the physical notch. No pill, no ring, no black extension —
    // nothing may render wider or lower than the hardware notch except the
    // robot itself. Hovering the notch/robot zone expands the island directly.

    static let robotSize: CGFloat = 20
    static let robotGap: CGFloat = 4

    /// Robot rect in container coords: right of the notch, feet on the notch's
    /// bottom edge (2pt lift).
    var robotRect: CGRect {
        let notchLeft = (windowFrame.width - notchSize.width) / 2
        let x = notchLeft + notchSize.width + NotchGeometry.robotGap
        let y = max(0, notchSize.height - NotchGeometry.robotSize - 2)
        return CGRect(x: x, y: y, width: NotchGeometry.robotSize, height: NotchGeometry.robotSize)
    }

    /// Hover zone while not expanded: physical notch ∪ robot, so entering either
    /// arms the hover-expand.
    var hoverZoneRect: CGRect {
        let notchLeft = (windowFrame.width - notchSize.width) / 2
        let notch = CGRect(x: notchLeft, y: 0, width: notchSize.width, height: notchSize.height)
        return notch.union(robotRect)
    }

    /// The expanded interactive rect (488 × 450 from the screen top) in container
    /// coords.
    var expandedRect: CGRect {
        let width = NotchGeometry.expandedWidth
        let height = NotchGeometry.expandedTotalHeight
        let x = (windowFrame.width - width) / 2
        return CGRect(x: x, y: 0, width: width, height: height)
    }

    // MARK: Path fitting

    /// Drop the extracted hardware bezel into the collapsed pill's notch zone.
    ///
    /// The bezel's bounding box ≈ the physical notch width, but the pill is much
    /// wider (`notch + 2·sideSlot`). A plain affine scale would stretch the
    /// silhouette horizontally (~1.85×) and squash the corner curves into
    /// ellipses — the exact distortion the hardware extraction exists to avoid.
    /// Instead we *widen* symmetrically: every point left of the bezel's midline
    /// shifts left by half the extra width, every point to the right shifts right
    /// by the same amount, so each curved corner is translated rigidly (shape
    /// preserved) and only the flat top gains length. Vertically we scale to the
    /// pill height leaving a 1pt gap at the bottom so the silhouette never clips.
    static func fit(_ path: CGPath, into rect: CGRect) -> CGPath {
        let bb = path.boundingBoxOfPath
        guard bb.width > 0, bb.height > 0 else { return path }

        let extra = max(0, rect.width - bb.width)
        let half = extra / 2
        let bottomGap: CGFloat = 1
        let sy = (rect.height - bottomGap) / bb.height
        let midX = bb.midX

        func remap(_ p: CGPoint) -> CGPoint {
            let shifted = p.x < midX ? p.x - half : p.x + half
            let x = rect.minX + (shifted - (bb.minX - half))
            let y = rect.minY + (p.y - bb.minY) * sy
            return CGPoint(x: x, y: y)
        }

        let out = CGMutablePath()
        path.applyWithBlock { ePtr in
            let e = ePtr.pointee
            switch e.type {
            case .moveToPoint:    out.move(to: remap(e.points[0]))
            case .addLineToPoint: out.addLine(to: remap(e.points[0]))
            case .addQuadCurveToPoint:
                out.addQuadCurve(to: remap(e.points[1]), control: remap(e.points[0]))
            case .addCurveToPoint:
                out.addCurve(to: remap(e.points[2]),
                             control1: remap(e.points[0]),
                             control2: remap(e.points[1]))
            case .closeSubpath:   out.closeSubpath()
            @unknown default:     break
            }
        }
        return out.isEmpty ? path : out
    }

    // MARK: Private hardware bezel extraction (progressive enhancement)
    //
    // NSScreen answers a private `bezelPath` selector returning the full display
    // bezel outline (screen-local coords, Y up). We walk its elements, isolate
    // the run that dips below the top edge within the aux-area X band (that's the
    // notch cutout), rebuild it in local top-left/Y-down coords, and validate the
    // result. Any failure returns nil and the parametric NotchShape takes over —
    // so the private API is a pure enhancement, never a dependency.

    static func extractBezel(_ screen: NSScreen, notchWidth: CGFloat, notchHeight: CGFloat) -> CGPath? {
        let sel = Selector(("bezelPath"))
        guard screen.responds(to: sel),
              let bez = screen.value(forKey: "bezelPath") as? NSBezierPath,
              bez.elementCount > 1 else { return nil }

        let frame = screen.frame
        let topY = frame.height
        let loX = (screen.auxiliaryTopLeftArea?.maxX ?? 0) - 20
        let hiX = (screen.auxiliaryTopRightArea?.minX ?? frame.width) + 20
        let notchLeftEdge = (frame.width - notchWidth) / 2

        let pts = UnsafeMutablePointer<NSPoint>.allocate(capacity: 3)
        defer { pts.deallocate() }

        func endPoint(_ t: NSBezierPath.ElementType) -> NSPoint {
            // The endpoint lives at a different index per element kind:
            //   moveTo/lineTo → pts[0]; cubic curveTo → pts[2];
            //   quadraticCurveTo (macOS 14+) → pts[1]; closePath writes no points.
            switch t {
            case .moveTo, .lineTo: return pts[0]
            case .curveTo:         return pts[2]
            case .closePath:       return pts[0] // unused for run detection; no points written
            @unknown default:
                if #available(macOS 14, *) {
                    if t == .quadraticCurveTo { return pts[1] }
                    if t == .cubicCurveTo     { return pts[2] }
                }
                return pts[0]
            }
        }

        var collected: [(NSBezierPath.ElementType, NSPoint, NSPoint, NSPoint)] = []
        var inRun = false
        var prev = NSPoint.zero

        for i in 0..<bez.elementCount {
            let t = bez.element(at: i, associatedPoints: pts)
            if t == .closePath { continue } // no points written; never part of the notch run
            let ep = endPoint(t)
            let dips = ep.y < topY - 1
            let inBand = ep.x >= loX && ep.x <= hiX

            if !inRun {
                if dips && inBand {
                    inRun = true
                    // Seed with the notch curve's true start (the previous point).
                    collected.append((.moveTo, prev, prev, prev))
                    collected.append((t, pts[0], pts[1], pts[2]))
                }
            } else {
                collected.append((t, pts[0], pts[1], pts[2]))
                if ep.y >= topY - 1 { break } // returned to the top edge — run done
            }
            prev = ep
        }
        guard collected.count > 1 else { return nil }

        func map(_ p: NSPoint) -> CGPoint { CGPoint(x: p.x - notchLeftEdge, y: topY - p.y) }
        let path = CGMutablePath()
        for (idx, el) in collected.enumerated() {
            let (t, p0, p1, p2) = el
            switch t {
            case .moveTo:
                if idx == 0 { path.move(to: map(p0)) } else { path.addLine(to: map(p0)) }
            case .lineTo:
                path.addLine(to: map(p0))
            case .curveTo:
                path.addCurve(to: map(p2), control1: map(p0), control2: map(p1))
            case .closePath:
                break // silhouette is closed explicitly below
            default:
                // macOS 14+ split the generic curve into explicit cases.
                // Quadratic stores control at p0, endpoint at p1; cubic keeps
                // the p0/p1 controls with the endpoint at p2.
                if #available(macOS 14, *), t == .quadraticCurveTo {
                    path.addQuadCurve(to: map(p1), control: map(p0))
                } else {
                    path.addCurve(to: map(p2), control1: map(p0), control2: map(p1))
                }
            }
        }
        path.closeSubpath()

        // Reject anything whose bounds aren't within 0.5x–2x the computed notch.
        let bb = path.boundingBoxOfPath
        guard bb.width > 0.5 * notchWidth, bb.width < 2 * notchWidth,
              bb.height > 0.5 * notchHeight, bb.height < 2 * notchHeight else { return nil }
        return path
    }
}
