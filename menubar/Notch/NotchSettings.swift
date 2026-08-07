import AppKit
import SwiftUI

// MARK: - Terminal allowlist
//
// Bundle identifiers of terminal / editor-with-integrated-terminal apps. Shared
// by SoundManager (suppress sounds when a terminal is frontmost — Mark is already
// looking) and TerminalJump (only activate an ancestor that is one of these).
// JetBrains IDEs are matched by prefix (many product bundle ids).

enum TerminalAllowlist {
    static let exact: Set<String> = [
        "com.apple.Terminal",
        "com.googlecode.iterm2",
        "dev.warp.Warp-Stable",
        "dev.warp.Warp",
        "io.alacritty",
        "org.alacritty",
        "net.kovidgoyal.kitty",
        "com.github.wez.wezterm",
        "co.zeit.hyper",
        "com.mitchellh.ghostty",
        "com.raphaelamorim.rio",
        "org.tabby",
        "com.microsoft.VSCode",
        "com.microsoft.VSCodeInsiders",
        "com.todesktop.230313mzl4w4u92",   // Cursor
        "com.exafunction.windsurf",         // Windsurf
        "dev.zed.Zed",
        "dev.zed.Zed-Preview",
    ]

    static func matches(_ bundleId: String?) -> Bool {
        guard let id = bundleId else { return false }
        if exact.contains(id) { return true }
        if id.hasPrefix("com.jetbrains.") || id.hasPrefix("com.google.android.studio") { return true }
        return false
    }
}

// MARK: - Visibility mode
//
// Governs when the collapsed pill is on screen. House rule: it appears on
// interaction, never unprompted. Default is `.auto`.
//   auto          — hidden at idle; reveals on pointer-enter, attention, or a
//                   done flash; folds back to nothing when done.
//   always        — the pill is always on screen (classic always-on behaviour).
//   attentionOnly — never reveals on hover; only appears for attention
//                   (needs_permission / question / error) or a done flash.

enum NotchVisibility: String, CaseIterable, Identifiable {
    case auto, always, attentionOnly
    var id: String { rawValue }
    var label: String {
        switch self {
        case .auto: return "Auto"
        case .always: return "Always"
        case .attentionOnly: return "Attention only"
        }
    }
}

// MARK: - Settings (UserDefaults toggles)

@MainActor
final class NotchSettings: ObservableObject {
    static let shared = NotchSettings()

    private let d = UserDefaults.standard
    private let kSounds = "notch.sounds"
    private let kAutoPop = "notch.autoPop"
    private let kVisibility = "notch.visibility"
    private let kHideSpriteIdle = "notch.hideSpriteWhenIdle"

    @Published var soundsEnabled: Bool {
        didSet { d.set(soundsEnabled, forKey: kSounds) }
    }
    @Published var autoPopEnabled: Bool {
        didSet { d.set(autoPopEnabled, forKey: kAutoPop) }
    }
    /// Contract §1 compact-idle: with this ON and 0 live sessions, the REVEALED
    /// pill drops the ring + sprite and narrows to `notchWidth + 16` (205pt).
    @Published var hideSpriteWhenIdle: Bool {
        didSet { d.set(hideSpriteWhenIdle, forKey: kHideSpriteIdle) }
    }
    /// When the collapsed pill is allowed on screen. Persisted; the controller's
    /// visibility state machine reads this on every reveal/hide decision.
    @Published var visibility: NotchVisibility {
        didSet { d.set(visibility.rawValue, forKey: kVisibility) }
    }

    private init() {
        // Default sounds + auto-pop ON when unset; visibility defaults to auto.
        if d.object(forKey: kSounds) == nil { d.set(true, forKey: kSounds) }
        if d.object(forKey: kAutoPop) == nil { d.set(true, forKey: kAutoPop) }
        soundsEnabled = d.bool(forKey: kSounds)
        autoPopEnabled = d.bool(forKey: kAutoPop)
        hideSpriteWhenIdle = d.bool(forKey: kHideSpriteIdle)   // default OFF
        visibility = NotchVisibility(rawValue: d.string(forKey: kVisibility) ?? "") ?? .auto
    }
}

// MARK: - Sounds + haptics
//
// System NSSound cues: Funk when a session needs attention, Glass when one
// finishes. 2s per-session cooldown so a burst of updates doesn't machine-gun
// the speaker, and fully suppressed when the frontmost app is a terminal/editor
// (Mark is already watching that window — no need to poke him).

@MainActor
final class SoundManager {
    static let shared = SoundManager()

    enum Cue {
        case needsAttention, done
        var systemName: String {
            switch self {
            case .needsAttention: return "Funk"
            case .done: return "Glass"
            }
        }
    }

    private var lastPlayed: [String: Date] = [:]
    private let cooldown: TimeInterval = 2

    func play(_ cue: Cue, session: String) {
        guard NotchSettings.shared.soundsEnabled else { return }
        if isTerminalFrontmost() { return }
        let now = Date()
        if let last = lastPlayed[session], now.timeIntervalSince(last) < cooldown { return }
        // Drop entries older than the cooldown window before recording — they can
        // no longer suppress anything, so keeping them would only leak memory as
        // new session ids accumulate over a weeks-long process life.
        lastPlayed = lastPlayed.filter { now.timeIntervalSince($0.value) < cooldown }
        lastPlayed[session] = now
        NSSound(named: cue.systemName)?.play()
    }

    func haptic() {
        guard NotchSettings.shared.soundsEnabled else { return }
        if isTerminalFrontmost() { return }
        NSHapticFeedbackManager.defaultPerformer.perform(.generic, performanceTime: .now)
    }

    private func isTerminalFrontmost() -> Bool {
        TerminalAllowlist.matches(NSWorkspace.shared.frontmostApplication?.bundleIdentifier)
    }
}
