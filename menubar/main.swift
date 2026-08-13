import SwiftUI
import AppKit
import Foundation
import ServiceManagement

// MARK: - Config

enum Config {
    static let base = "http://127.0.0.1:8934"

    // Runtime lives OUTSIDE any TCC-protected folder (no ~/Documents). The
    // installed runtime (server.mjs, dashboard.html, docs/, .cache/, server.log)
    // sits in ~/Library/Application Support/AI Ops — same pattern as the
    // whatsapp-claude-bridge. Resolution order:
    //   1. $AIOPS_SERVER_DIR — dev override (run from the repo without installing)
    //   2. bundle-adjacent server.mjs — the app bundle sitting in the repo next to
    //      server.mjs (a dev build). Bundle-adjacency is a STRONGER signal of intent
    //      than the shared install: it means "run THIS checkout's server". Checked
    //      before App Support so a repo build never silently runs last-install's
    //      stale server.mjs (which made freshly-edited code appear to do nothing).
    //      The installed /Applications bundle has no adjacent server.mjs, so it
    //      falls through to (3) as before.
    //   3. ~/Library/Application Support/AI Ops — the installed runtime (TCC-free)
    // The final ~/Documents fallback exists only so an un-migrated dev checkout
    // still boots; a real install never reaches it.
    static let serverDir: String = {
        let fm = FileManager.default
        // 1. Dev override.
        let env = ProcessInfo.processInfo.environment["AIOPS_SERVER_DIR"] ?? ""
        if !env.isEmpty, fm.fileExists(atPath: (env as NSString).appendingPathComponent("server.mjs")) {
            return env
        }
        let home = fm.homeDirectoryForCurrentUser
        // 2. Bundle sitting next to server.mjs in the repo (dev build). Wins over the
        //    shared install so edits take effect without a reinstall.
        let bundleParent = Bundle.main.bundleURL.deletingLastPathComponent()
        if fm.fileExists(atPath: bundleParent.appendingPathComponent("server.mjs").path) {
            return bundleParent.path
        }
        // 3. Installed runtime under Application Support (TCC-free).
        let appSupport = home.appendingPathComponent("Library/Application Support/AI Ops")
        if fm.fileExists(atPath: appSupport.appendingPathComponent("server.mjs").path) {
            return appSupport.path
        }
        // Final dev fallback (un-migrated checkout).
        return home.appendingPathComponent("Documents/Claude Sessions").path
    }()

    static let serverScript: String = serverDir + "/server.mjs"

    // No version-pinned paths. Prefer the newest nvm-installed node (any
    // user, any version), then common Homebrew/system locations, then fall
    // back to resolving `node` via a login shell at spawn time.
    static let nodeCandidates: [String] = {
        var candidates: [String] = []
        let home = FileManager.default.homeDirectoryForCurrentUser
        let nvmDir = home.appendingPathComponent(".nvm/versions/node")
        if let entries = try? FileManager.default.contentsOfDirectory(atPath: nvmDir.path) {
            // Sort version dirs (e.g. "v22.15.0") descending so the newest wins.
            let sorted = entries.sorted { a, b in
                a.compare(b, options: .numeric) == .orderedDescending
            }
            for v in sorted {
                let bin = nvmDir.appendingPathComponent(v).appendingPathComponent("bin/node").path
                candidates.append(bin)
            }
        }
        candidates.append("/opt/homebrew/bin/node")
        candidates.append("/usr/local/bin/node")
        return candidates
    }()
}

// MARK: - Brand (AI Makers)
//
// Dark-only. The native app is a dark-glass surface end to end (the notch island
// + the status item); the browser dashboard owns light mode. Only solid accent
// and state colours live here now — every cream / light-mode surface colour was
// removed with the legacy MenuBarExtra panel.

enum Brand {
    // Terracotta — accents, active markers, links, focus.
    static let terracotta = Color(red: 0.851, green: 0.467, blue: 0.341)      // #D97757
    static let terracottaDark = Color(red: 0.702, green: 0.353, blue: 0.227)  // #B35A3A (hover/pressed)
    static let terracottaDeep = Color(red: 0.541, green: 0.271, blue: 0.188)  // #8A4530 (emphasis text)

    // Distinct accent for Codex/ChatGPT accounts, so provider is readable at a
    // glance next to the terracotta Claude accounts.
    static let codexTeal = Color(red: 0.06, green: 0.64, blue: 0.50)

    // Green/red counts for the automations health glance.
    static let ok = Color(red: 0.133, green: 0.773, blue: 0.369)   // #22C55E
    static let bad = Color(red: 0.937, green: 0.267, blue: 0.267)  // #EF4444
}

// MARK: - Models

struct Account: Codable, Identifiable {
    var id: String { service }
    let provider: String?          // "claude" | "codex"; absent => claude
    let service: String
    let email: String?             // Claude only; codex has none (use label)
    let label: String?             // Codex display label (and claude mirror)
    let orgTitle: String?          // Codex org, if any
    let plan: String?
    let isActive: Bool?
    let status: String?
    let usage: Usage?
    let usageError: String?
    let error: String?

    var active: Bool { isActive ?? false }

    // Provider identity (default claude when the field is missing).
    var providerName: String { provider ?? "claude" }
    var isCodex: Bool { providerName == "codex" }

    // Display name: codex has no email, so fall back to label, then service.
    var displayName: String {
        if let e = email, !e.isEmpty { return e }
        if let l = label, !l.isEmpty { return l }
        return service
    }

    // Not switchable while the token itself is dead — switching would just fail.
    // Codex is switchable only while its token is healthy (status == "ok").
    var isSwitchable: Bool {
        if isCodex { return status == "ok" }
        return status != "needs_refresh"
    }

    // Muted one-line status to show in place of usage bars when usage is
    // unavailable but the account itself still renders (never blank).
    var degradedNote: String? {
        // Codex: any non-ok status means the OAuth token needs re-linking.
        if isCodex {
            if let s = status, s != "ok" { return "Reconnect Codex" }
            guard usage == nil else { return nil }
            if usageError != nil { return "Usage unavailable" }
            return nil
        }
        switch status {
        case "needs_refresh":
            return "Session expired — re-add to refresh"
        case "error":
            return "Usage unavailable — tap Refresh"
        default:
            guard usage == nil else { return nil }
            // A usage-endpoint error (incl. 429 throttling) means usage could
            // not be fetched — NOT that the account is at its limit. True
            // at-limit shows as 100% bars from real usage data.
            if usageError != nil { return "Usage unavailable" }
            return nil
        }
    }

    // Worst weekly percent (weekly_all / weekly_scoped)
    var worstWeeklyPercent: Int {
        guard let limits = usage?.limits else { return 0 }
        return limits
            .filter { $0.kind == "weekly_all" || $0.kind == "weekly_scoped" }
            .map { $0.percent ?? 0 }
            .max() ?? 0
    }

    // Worst weekly severity, considering percent thresholds too
    var worstWeeklySeverity: String {
        guard let limits = usage?.limits else { return "normal" }
        let weekly = limits.filter { $0.kind == "weekly_all" || $0.kind == "weekly_scoped" }
        if weekly.contains(where: { ($0.severity == "high") || (($0.percent ?? 0) >= 90) }) { return "high" }
        if weekly.contains(where: { ($0.severity == "warning") || (($0.percent ?? 0) >= 70) }) { return "warning" }
        return "normal"
    }
}

struct Usage: Codable {
    let limits: [Limit]?
    let five_hour: Window?
    let seven_day: Window?
}

struct Limit: Codable, Identifiable {
    var id: String { (kind ?? "") + (label ?? "") }
    let kind: String?
    let group: String?
    let percent: Int?
    let severity: String?
    let resets_at: String?
    let label: String?
    let is_active: Bool?
}

struct Window: Codable {
    let utilization: Int?
    let resets_at: String?
}

struct Session: Codable, Identifiable {
    let id: String
    let title: String?
    let cwd: String?
    let gitBranch: String?
    let lastTimestamp: String?
    let userCount: Int?
    let assistantCount: Int?
    let account: String?           // owning account email/slug for per-account (CLAUDE_CONFIG_DIR) sessions; nil = global

    var projectBasename: String {
        guard let cwd = cwd, !cwd.isEmpty else { return "" }
        return (cwd as NSString).lastPathComponent
    }

    // Short account tag for the RECENTS row (local-part of the email, else slug).
    var accountTag: String? {
        guard let a = account, !a.isEmpty else { return nil }
        if let at = a.firstIndex(of: "@") { return String(a[..<at]) }
        return a
    }
}

// Running claude CLI sessions summary (/api/claude/running) — drives whether the
// switch confirm offers the migration choices.
struct RunningInfo: Codable {
    let count: Int?            // migratable (non-pinned, mappable) running sessions
    let pinned: Int?
    let unmappable: Int?
}

// Live migration status (/api/migration) for the footer indicator.
struct MigrationStatus: Codable {
    let active: Bool?
    let mode: String?
    let total: Int?
    let done: Int?
    let remaining: Int?
}

struct Automation: Codable, Identifiable {
    let id: String
    let kind: String?
    let name: String?
    let schedule: String?
    let target: String?
    let status: String?          // "running" | "idle" | "error"
    let enabled: Bool?
    let lastExit: Int?
    let lastRun: String?
    let nextRun: String?
    let logPath: String?

    // Failed = server flagged error, or last invocation exited non-zero.
    var failed: Bool { status == "error" || (lastExit ?? 0) != 0 }
    var running: Bool { status == "running" }
}

// Phase 5: one row of GET /api/services — powers the bridge health line in the
// notch gear view. Read-only glance; the dashboard owns the controls.
struct ServiceSnap: Codable, Identifiable {
    struct Launchd: Codable {
        let label: String?
        let loaded: Bool?
        let pid: Int?
    }
    struct Health: Codable {
        let connected: Bool?
        let loggedOut: Bool?
    }
    let name: String
    let label: String?
    let up: Bool?
    let error: String?
    let launchd: Launchd?
    let health: Health?

    var id: String { name }
    var displayLabel: String { label ?? name }
    /// ok = API up AND (no health detail OR connected); degraded = up but the
    /// service says it isn't connected; down = API unreachable.
    var healthTier: Int {
        if up == true { return (health?.connected ?? true) ? 0 : 1 }
        return 2
    }
    var stateWord: String {
        switch healthTier {
        case 0: return health?.connected == true ? "connected" : "up"
        case 1: return health?.loggedOut == true ? "logged out" : "not connected"
        default: return "down"
        }
    }
}

struct ServicesResponse: Codable { let services: [ServiceSnap] }

struct SaveCurrentResult: Codable {
    let email: String?
    let plan: String?
    let service: String?
}

struct LoginStatus: Codable {
    let status: String
    let email: String?
    let error: String?
}

// MARK: - Helpers

enum Severity {
    static func color(_ s: String) -> Color {
        switch s {
        case "high": return Color(red: 0.937, green: 0.267, blue: 0.267)   // #EF4444 red
        case "warning": return Brand.terracotta                            // #D97757 terracotta
        default: return Color(red: 0.133, green: 0.773, blue: 0.369)       // #22C55E green
        }
    }
    // Derive from a percent + optional server severity
    static func from(percent: Int, severity: String?) -> String {
        if severity == "high" || percent >= 90 { return "high" }
        if severity == "warning" || percent >= 70 { return "warning" }
        return "normal"
    }
}

func parseISO(_ s: String?) -> Date? {
    guard let s = s, !s.isEmpty else { return nil }
    let f1 = ISO8601DateFormatter()
    f1.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let d = f1.date(from: s) { return d }
    let f2 = ISO8601DateFormatter()
    f2.formatOptions = [.withInternetDateTime]
    if let d = f2.date(from: s) { return d }
    // Fallback: trim excessive fractional digits (microseconds -> millis)
    if let range = s.range(of: #"\.\d+"#, options: .regularExpression) {
        var trimmed = s
        let frac = String(s[range]).prefix(4) // ".ddd"
        trimmed.replaceSubrange(range, with: String(frac))
        if let d = f1.date(from: trimmed) { return d }
    }
    return nil
}

// "resets in 2d 4h" from a future ISO date
func resetCaption(_ iso: String?) -> String? {
    guard let d = parseISO(iso) else { return nil }
    let secs = d.timeIntervalSinceNow
    if secs <= 0 { return "resets now" }
    return "resets in " + shortDuration(secs)
}

func shortDuration(_ secs: TimeInterval) -> String {
    let total = Int(secs)
    let days = total / 86400
    let hours = (total % 86400) / 3600
    let mins = (total % 3600) / 60
    if days > 0 { return "\(days)d \(hours)h" }
    if hours > 0 { return "\(hours)h \(mins)m" }
    return "\(mins)m"
}

// relative past time e.g. "3h ago"
func relativePast(_ iso: String?) -> String {
    guard let d = parseISO(iso) else { return "" }
    let secs = -d.timeIntervalSinceNow
    if secs < 60 { return "just now" }
    let total = Int(secs)
    let days = total / 86400
    let hours = (total % 86400) / 3600
    let mins = (total % 3600) / 60
    if days > 0 { return "\(days)d ago" }
    if hours > 0 { return "\(hours)h ago" }
    return "\(mins)m ago"
}

// MARK: - API Client

/// Result of a respond() round-trip. `networkError` is deliberately distinct from
/// `alreadyAnswered` so the UI can keep a prompt retryable after a transient blip.
enum RespondOutcome { case sent, alreadyAnswered, networkError }

/// Result of a cross-session message POST (/api/live/:id/message).
/// - `ok(receipt:)` — the frame was written. `receipt` mirrors the peer's
///   `peer_message_status` ("held" | "denied" | "expired", plus a late
///   "delivered" once a held message is approved). The CLI sends NO receipt for
///   an ordinary accepted message, so nil is the happy path, not a missing ack.
/// - `refused(code:message:)` — the server said no (404 NOT_FOUND, or 409 with
///   code READONLY | MANAGED | NO_SOCKET | PROTOCOL). Terminal for this attempt.
/// - `networkError` — never reached the server; retryable.
enum MessageOutcome {
    case ok(receipt: String?)
    case refused(code: String, message: String)
    case networkError
}

actor API {
    static let shared = API()

    private func url(_ path: String) -> URL { URL(string: Config.base + path)! }

    func ping() async -> Bool {
        var req = URLRequest(url: url("/"))
        req.timeoutInterval = 2
        do {
            let (_, resp) = try await URLSession.shared.data(for: req)
            if let http = resp as? HTTPURLResponse { return http.statusCode < 500 }
            return true
        } catch { return false }
    }

    func getAccounts() async throws -> [Account] {
        var req = URLRequest(url: url("/api/accounts"))
        req.timeoutInterval = 8
        let (data, _) = try await URLSession.shared.data(for: req)
        return try JSONDecoder().decode([Account].self, from: data)
    }

    func getSessions() async throws -> [Session] {
        var req = URLRequest(url: url("/api/sessions"))
        req.timeoutInterval = 8
        let (data, _) = try await URLSession.shared.data(for: req)
        return try JSONDecoder().decode([Session].self, from: data)
    }

    func getAutomations() async throws -> [Automation] {
        var req = URLRequest(url: url("/api/automations"))
        req.timeoutInterval = 8
        let (data, _) = try await URLSession.shared.data(for: req)
        return try JSONDecoder().decode([Automation].self, from: data)
    }

    // Phase 5: registered external services (bridge et al) — read-only glance.
    func getServices() async throws -> [ServiceSnap] {
        var req = URLRequest(url: url("/api/services"))
        req.timeoutInterval = 8
        let (data, _) = try await URLSession.shared.data(for: req)
        return try JSONDecoder().decode(ServicesResponse.self, from: data).services
    }

    @discardableResult
    func post(_ path: String, body: [String: Any]? = nil) async throws -> Data {
        var req = URLRequest(url: url(path))
        req.httpMethod = "POST"
        req.timeoutInterval = 10
        if let body = body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let (data, _) = try await URLSession.shared.data(for: req)
        return data
    }

    func resume(_ id: String) async throws { try await post("/api/resume/\(id)") }

    // Forward a decision to a held blocking event (permission/question).
    // Contract: Content-Type must be application/json; a native client sends NO
    // Origin header (don't fabricate one) so it passes the origin guard.
    //
    // Distinguishes a real server rejection (404 already-answered/reaped, or any
    // non-200) from a NETWORK failure (thrown): a transient blip must not be shown
    // to Mark as "expired" nor latch a permanent error that blocks retry.
    func respond(sessionId: String, decision: String, reason: String?) async -> RespondOutcome {
        var req = URLRequest(url: url("/api/live/\(sessionId)/respond"))
        req.httpMethod = "POST"
        req.timeoutInterval = 10
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body: [String: Any] = ["decision": decision]
        if let reason = reason, !reason.isEmpty { body["reason"] = reason }
        req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        do {
            let (_, resp) = try await URLSession.shared.data(for: req)
            return (resp as? HTTPURLResponse)?.statusCode == 200 ? .sent : .alreadyAnswered
        } catch { return .networkError }
    }

    // Send a cross-session message into a live CLI session. Same transport rules
    // as respond(): application/json, no fabricated Origin.
    //
    // Timeout is deliberately longer than respond's — the server writes the
    // frame and then waits up to ~4s for the peer's receipt before answering.
    func sendMessage(sessionId: String, text: String) async -> MessageOutcome {
        var req = URLRequest(url: url("/api/live/\(sessionId)/message"))
        req.httpMethod = "POST"
        req.timeoutInterval = 15
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["text": text])
        do {
            let (data, resp) = try await URLSession.shared.data(for: req)
            let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            if (resp as? HTTPURLResponse)?.statusCode == 200 {
                return .ok(receipt: obj?["receipt"] as? String)
            }
            return .refused(code: (obj?["code"] as? String) ?? "ERROR",
                            message: (obj?["error"] as? String) ?? "")
        } catch { return .networkError }
    }

    // Provider-aware activate: Claude switches by {service}; Codex by
    // {provider:"codex", id}. Both hit /api/accounts/activate. `migrate` (Claude
    // only) is "idle" | "now" | "none" for running-session handling.
    func activate(_ acc: Account, migrate: String = "none") async throws {
        if acc.isCodex {
            try await post("/api/accounts/activate", body: ["provider": "codex", "id": acc.id])
        } else {
            try await post("/api/accounts/activate", body: ["service": acc.service, "migrate": migrate])
        }
    }

    func getRunning() async throws -> RunningInfo {
        var req = URLRequest(url: url("/api/claude/running"))
        req.timeoutInterval = 8
        let (data, _) = try await URLSession.shared.data(for: req)
        return try JSONDecoder().decode(RunningInfo.self, from: data)
    }

    func getMigration() async throws -> MigrationStatus {
        var req = URLRequest(url: url("/api/migration"))
        req.timeoutInterval = 8
        let (data, _) = try await URLSession.shared.data(for: req)
        return try JSONDecoder().decode(MigrationStatus.self, from: data)
    }

    func openTerminal(_ service: String) async throws {
        try await post("/api/accounts/open-terminal", body: ["service": service])
    }
    func loginStart() async throws { try await post("/api/accounts/login-start") }
    // Provider-aware remove, mirroring activate(): Claude removes by {service};
    // Codex requires {provider:"codex", id}. Sending {service} for a Codex account
    // hits the server's Claude branch, which finds no keychain entry and silently
    // no-ops — the Codex stash survives and the account reappears on next load.
    func removeAccount(_ acc: Account) async throws {
        if acc.isCodex {
            try await post("/api/accounts/remove", body: ["provider": "codex", "id": acc.id])
        } else {
            try await post("/api/accounts/remove", body: ["service": acc.service])
        }
    }
    func loginStatus() async throws -> LoginStatus {
        var req = URLRequest(url: url("/api/accounts/login-status"))
        req.timeoutInterval = 8
        let (data, _) = try await URLSession.shared.data(for: req)
        return try JSONDecoder().decode(LoginStatus.self, from: data)
    }
}

// MARK: - Server lifecycle

enum ServerLauncher {
    static func nodePath() -> String {
        for c in Config.nodeCandidates where FileManager.default.isExecutableFile(atPath: c) { return c }
        // Last resort: resolve `node` via a login shell so user-specific PATH
        // customizations (asdf, custom installs, etc.) are still honored.
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/zsh")
        proc.arguments = ["-lc", "command -v node"]
        let pipe = Pipe()
        proc.standardOutput = pipe
        proc.standardError = FileHandle.nullDevice
        do {
            try proc.run()
            proc.waitUntilExit()
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            if let out = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
               !out.isEmpty, FileManager.default.isExecutableFile(atPath: out) {
                return out
            }
        } catch {
            // fall through
        }
        return "/usr/bin/env" // last resort; will run `env node`
    }

    static func ensureRunning() async {
        if await API.shared.ping() { return }
        spawn()
        // poll up to ~6s
        for _ in 0..<30 {
            try? await Task.sleep(nanoseconds: 200_000_000)
            if await API.shared.ping() { return }
        }
    }

    static func spawn() {
        NSLog("AI Ops: spawning server from \(Config.serverDir)")
        let node = nodePath()
        let proc = Process()
        if node == "/usr/bin/env" {
            proc.executableURL = URL(fileURLWithPath: "/usr/bin/env")
            proc.arguments = ["node", Config.serverScript]
        } else {
            proc.executableURL = URL(fileURLWithPath: node)
            proc.arguments = [Config.serverScript]
        }
        proc.currentDirectoryURL = URL(fileURLWithPath: Config.serverDir)
        // detach stdout/stderr to the log file
        let logPath = Config.serverDir + "/server.log"
        if !FileManager.default.fileExists(atPath: logPath) {
            FileManager.default.createFile(atPath: logPath, contents: nil)
        }
        if let fh = FileHandle(forWritingAtPath: logPath) {
            fh.seekToEndOfFile()
            proc.standardOutput = fh
            proc.standardError = fh
        }
        do { try proc.run() } catch { NSLog("Failed to spawn server: \(error)") }
    }
}

// MARK: - App State

@MainActor
final class AppState: ObservableObject {
    static let shared = AppState()

    @Published var accounts: [Account] = []
    @Published var sessions: [Session] = []
    @Published var automations: [Automation] = []
    @Published var services: [ServiceSnap] = []   // Phase 5: bridge health glance
    @Published var loading = false
    @Published var lastError: String?
    @Published var loginWaiting = false   // one-click OAuth: browser sign-in in progress
    @Published var startAtLogin = false
    @Published var runningClaudeCount = 0  // migratable running claude CLI sessions
    @Published var migration: MigrationStatus? = nil  // live migration indicator

    private var timer: Timer?
    private var loginPollTask: Task<Void, Never>?
    private var migrationPollTask: Task<Void, Never>?

    var migrationActive: Bool { migration?.active ?? false }

    var activeAccount: Account? { accounts.first(where: { $0.active }) ?? accounts.first }

    // Menubar status icon drives off the active CLAUDE account only — a codex
    // account (which has no usage limits) must never steer the icon.
    var activeClaudeAccount: Account? {
        let claude = accounts.filter { !$0.isCodex }
        return claude.first(where: { $0.active }) ?? claude.first
    }

    // Automations health glance (footer).
    var automationsTotal: Int { automations.count }
    var automationsRunning: Int { automations.filter { $0.running }.count }
    var automationsFailed: Int { automations.filter { $0.failed }.count }

    func start() {
        refreshStartAtLogin()
        Task {
            await ServerLauncher.ensureRunning()
            await refreshAll()
        }
        timer = Timer.scheduledTimer(withTimeInterval: 180, repeats: true) { [weak self] _ in
            Task {
                await self?.loadAccounts()
                await self?.loadAutomations()
                await self?.loadServices()
            }
        }
    }

    func refreshAll() async {
        loading = true
        async let a: () = loadAccounts()
        async let s: () = loadSessions()
        async let au: () = loadAutomations()
        async let sv: () = loadServices()
        _ = await (a, s, au, sv)
        loading = false
    }

    func loadAccounts() async {
        do {
            let acc = try await API.shared.getAccounts()
            self.accounts = acc
            self.lastError = nil
        } catch {
            self.lastError = "accounts: \(error.localizedDescription)"
        }
        await loadRunning()
    }

    // Refresh the migratable running-session count so the switch confirm knows
    // whether to offer the migration choices. Non-fatal.
    func loadRunning() async {
        if let info = try? await API.shared.getRunning() {
            self.runningClaudeCount = info.count ?? 0
        }
    }

    func loadSessions() async {
        do {
            let s = try await API.shared.getSessions()
            self.sessions = Array(s.prefix(20))
        } catch {
            self.lastError = "sessions: \(error.localizedDescription)"
        }
    }

    func loadAutomations() async {
        do {
            self.automations = try await API.shared.getAutomations()
        } catch {
            // Non-fatal: the glance just hides if the endpoint is unavailable.
            self.automations = []
        }
    }

    // Phase 5: bridge (and future services) health for the gear glance.
    func loadServices() async {
        do {
            self.services = try await API.shared.getServices()
        } catch {
            // Non-fatal: the glance just hides if the endpoint is unavailable.
            self.services = []
        }
    }

    // migrate: "idle" (graceful when idle) | "now" (restart running immediately)
    // | "none" (leave running sessions on the old account).
    func activate(_ acc: Account, migrate: String = "none") {
        Task {
            try? await API.shared.activate(acc, migrate: migrate)
            await loadAccounts()
            if !acc.isCodex && migrate != "none" { startMigrationPolling() }
        }
    }

    // Poll /api/migration while a migration is in flight so the footer shows a
    // live "migrating N sessions…" indicator that clears when done.
    private func startMigrationPolling() {
        migrationPollTask?.cancel()
        migrationPollTask = Task { [weak self] in
            for _ in 0..<400 { // ~ up to 33 min at 5s cadence (covers the server's 30-min idle cap)
                guard let self = self else { return }
                if Task.isCancelled { return }
                if let m = try? await API.shared.getMigration() {
                    self.migration = m
                    if !(m.active ?? false) {
                        // one last account refresh, then clear the indicator shortly after
                        await self.loadAccounts()
                        try? await Task.sleep(nanoseconds: 4_000_000_000)
                        self.migration = nil
                        return
                    }
                }
                try? await Task.sleep(nanoseconds: 5_000_000_000)
            }
            self?.migration = nil
        }
    }

    func openTerminal(_ acc: Account) {
        Task { try? await API.shared.openTerminal(acc.service) }
    }

    func resume(_ id: String) {
        Task { try? await API.shared.resume(id) }
    }

    // One-click OAuth: kick off the loopback login (opens the browser
    // server-side), then poll login-status until the account lands.
    func addAccount() {
        Task {
            do {
                try await API.shared.loginStart()
                self.loginWaiting = true
                self.startLoginPolling()
            } catch {
                self.lastError = "login: \(error.localizedDescription)"
            }
        }
    }

    private func startLoginPolling() {
        loginPollTask?.cancel()
        loginPollTask = Task { [weak self] in
            // Poll ~1.5s for up to ~5 minutes.
            for _ in 0..<200 {
                try? await Task.sleep(nanoseconds: 1_500_000_000)
                if Task.isCancelled { return }
                guard let self = self else { return }
                guard let status = try? await API.shared.loginStatus() else { continue }
                if status.status == "done" {
                    self.loginWaiting = false
                    await self.loadAccounts()
                    return
                } else if status.status == "error" {
                    self.loginWaiting = false
                    self.lastError = "login: \(status.error ?? "failed")"
                    return
                } else if status.status == "idle" {
                    self.loginWaiting = false
                    return
                }
            }
            self?.loginWaiting = false
        }
    }

    func cancelLogin() {
        loginPollTask?.cancel()
        loginPollTask = nil
        loginWaiting = false
    }

    func remove(_ acc: Account) {
        Task {
            try? await API.shared.removeAccount(acc)
            await loadAccounts()
        }
    }

    // MARK: Start at Login (SMAppService)

    func refreshStartAtLogin() {
        if #available(macOS 13.0, *) {
            startAtLogin = (SMAppService.mainApp.status == .enabled)
        }
    }

    func setStartAtLogin(_ on: Bool) {
        if #available(macOS 13.0, *) {
            // SMAppService registers whichever bundle is RUNNING. Enabling this from
            // a repo/dev build points the login item at the Documents copy —
            // resurrecting the TCC nag the installer exists to kill. Warn (don't
            // block) so it's diagnosable; enable from the installed /Applications app.
            if on, !Bundle.main.bundlePath.hasPrefix("/Applications/") {
                NSLog("AI Ops: Start-at-Login registering a bundle OUTSIDE /Applications (\(Bundle.main.bundlePath)) — the login item will launch this copy. Enable it from the installed /Applications app instead.")
            }
            do {
                if on { try SMAppService.mainApp.register() }
                else { try SMAppService.mainApp.unregister() }
            } catch {
                NSLog("SMAppService error: \(error)")
            }
            refreshStartAtLogin()
        }
    }
}

// MARK: - Shared usage helpers (used by the notch island's usage rows)

// Order: session, weekly_all, weekly_scoped(s)
func orderedLimits(_ acc: Account) -> [Limit] {
    let limits = acc.usage?.limits ?? []
    let session = limits.filter { $0.kind == "session" }
    let all = limits.filter { $0.kind == "weekly_all" }
    let scoped = limits.filter { $0.kind == "weekly_scoped" }
    return session + all + scoped
}

func displayLabel(_ lim: Limit) -> String {
    switch lim.kind {
    case "session": return "Current session"
    case "weekly_all": return "All models"
    case "weekly_scoped": return lim.label ?? "Scoped"
    default: return lim.label ?? (lim.kind ?? "Limit")
    }
}

// MARK: - App

final class AppDelegate: NSObject, NSApplicationDelegate {
    // Owns the notch overlay window (see menubar/Notch/). Kept alive for the
    // process lifetime. Constructed on the main actor in
    // applicationDidFinishLaunching. There is NO menu-bar status item and NO
    // MenuBarExtra scene — the notch island is the only surface. All former
    // menu-bar duties (Open Dashboard / Start at Login / Quit / sound + auto-pop
    // + visibility toggles) live on the island: right-click the pill for the
    // fast NSMenu, or open the card and use the gear popover.
    var notch: NotchController?

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Accessory app: no Dock icon, no menu-bar item. LSUIElement is set in
        // Info.plist; make the activation policy explicit so a stray window can
        // never promote us to a regular app.
        NSApp.setActivationPolicy(.accessory)

        // Kick off server-ensure + initial data load at launch, independent of
        // the island ever being opened.
        AppState.shared.start()

        // Start the live SSE stream (self-reconnecting; harmless if the server
        // isn't up yet — it backs off and retries until it is).
        LiveStore.shared.start()

        // Bring up the clean-room notch overlay. No-op on screens without a
        // display, so this never blocks or crashes launch. The notch observes
        // LiveStore for session/pending state and drives auto-pop off it.
        let controller = NotchController()
        self.notch = controller
        controller.install(live: LiveStore.shared)
    }
}

@main
struct AIOpsMenubarApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate

    // The notch island (built in AppDelegate) is the ONLY user surface. There is
    // no MenuBarExtra and no NSStatusItem — Mark rejected the menu-bar diamond. An
    // `App` still needs one Scene, so this is an empty Settings scene that renders
    // nothing (an LSUIElement app has no Settings/Preferences menu to open it).
    // To quit: right-click the pill → Quit, or open the card → gear → Quit.
    var body: some Scene {
        Settings { EmptyView() }
    }
}
