import AppKit
import Darwin

// MARK: - Terminal jumping
//
// Given a session's `cli_pid` (the nearest claude/codex CLI ancestor pid the
// hook resolved), walk the process ancestry to the owning terminal/editor app
// and bring it to the front. `cli_pid` is best-effort and nullable per the
// contract, so every path has a fallback: when the pid walk can't reach an
// allowlisted app, resume the session server-side (POST /api/resume/:id), which
// reuses the server's own AppleScript tab-targeting (resumeSession) rather than
// reimplementing tty targeting on the client.

enum TerminalJump {

    /// Try to focus the terminal window hosting `cli_pid`. Returns true if an
    /// allowlisted owner app was found and activated (session is alive in it);
    /// false means the caller should fall back to a server-side resume.
    @MainActor
    static func focus(cliPid: Int?) -> Bool {
        guard let pid = cliPid, pid > 0 else { return false }

        // Snapshot running apps once, keyed by pid, so each ancestry hop is O(1).
        var appByPid: [pid_t: NSRunningApplication] = [:]
        for app in NSWorkspace.shared.runningApplications {
            appByPid[app.processIdentifier] = app
        }

        var current = pid_t(pid)
        var hops = 0
        while current > 1 && hops < 12 {
            if let app = appByPid[current], TerminalAllowlist.matches(app.bundleIdentifier) {
                // `activate` returns false when macOS 14+ cooperative activation
                // refuses (a background LSUIElement app has no activation yield).
                // Return that result so a dead click falls back to the server-side
                // resume instead of silently doing nothing.
                return app.activate(options: [.activateIgnoringOtherApps])
            }
            guard let parent = parentPid(of: current), parent != current else { break }
            current = parent
            hops += 1
        }
        return false
    }

    /// Parent pid via proc_pidinfo(PROC_PIDT_SHORTBSDINFO). Returns nil on any
    /// libproc failure (dead pid, permission) so the walk terminates cleanly.
    private static func parentPid(of pid: pid_t) -> pid_t? {
        var info = proc_bsdshortinfo()
        let size = Int32(MemoryLayout<proc_bsdshortinfo>.size)
        let got = proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 0, &info, size)
        guard got == size else { return nil }
        return pid_t(info.pbsi_ppid)
    }
}
