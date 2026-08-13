import Foundation
import AppKit
import Combine

// MARK: - Live event store
//
// A streaming client for the AI Ops server's SSE event layer (/api/events).
// Maintains the live session map, derives a single glanceable priority state +
// pending count for the notch, plays the transition sounds, and owns the
// respond() round-trip to /api/live/:id/respond.
//
// Clean-room, written from the event-layer client contract (server.mjs). No
// third-party SSE library — a raw URLSession.bytes line parser with heartbeat
// tolerance and exponential-backoff reconnect.

// MARK: Wire models (SessionPublic + pending)

/// Arbitrary JSON captured verbatim so a permission's raw `tool_input` can be
/// pretty-printed without the client knowing the tool's schema.
enum JSONValue: Decodable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case null
    case array([JSONValue])
    case object([String: JSONValue])

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null; return }
        if let b = try? c.decode(Bool.self) { self = .bool(b); return }
        if let n = try? c.decode(Double.self) { self = .number(n); return }
        if let s = try? c.decode(String.self) { self = .string(s); return }
        if let a = try? c.decode([JSONValue].self) { self = .array(a); return }
        if let o = try? c.decode([String: JSONValue].self) { self = .object(o); return }
        self = .null
    }

    /// Foundation object suitable for JSONSerialization pretty-printing.
    var foundation: Any {
        switch self {
        case .string(let s): return s
        case .number(let n):
            // `Int(Double)` TRAPS for magnitudes outside Int64 (e.g. a snowflake
            // id like 1e20, or Infinity serialized as 1e999) — remote tool_input
            // could crash the whole app. `Int(exactly:)` returns nil instead,
            // leaving the value as a Double for JSONSerialization to render.
            if n == n.rounded(), let i = Int(exactly: n) { return i }
            return n
        case .bool(let b): return b
        case .null: return NSNull()
        case .array(let a): return a.map { $0.foundation }
        case .object(let o): return o.mapValues { $0.foundation }
        }
    }

    /// Sorted, pretty-printed JSON. Falls back to a compact description on any
    /// serialization failure (e.g. non-finite doubles).
    var pretty: String {
        let obj = foundation
        if JSONSerialization.isValidJSONObject(obj),
           let data = try? JSONSerialization.data(withJSONObject: obj, options: [.prettyPrinted, .sortedKeys]),
           let s = String(data: data, encoding: .utf8) {
            return s
        }
        // Scalars aren't valid top-level JSON objects — render them directly.
        switch self {
        case .string(let s): return s
        case .number(let n):
            if n == n.rounded(), let i = Int(exactly: n) { return String(i) }
            return String(n)
        case .bool(let b): return b ? "true" : "false"
        case .null: return "null"
        default: return "\(obj)"
        }
    }
}

struct PendingPayload: Decodable {
    let tool_name: String?
    let tool_input: JSONValue?
    let permission_mode: String?
}

struct Pending: Decodable, Equatable {
    let id: String
    let type: String              // "permission" | "question"
    let payload: PendingPayload?
    let received_at: Double?

    // Equatable on identity only — the payload is immutable per pending id.
    static func == (a: Pending, b: Pending) -> Bool { a.id == b.id }

    var isPermission: Bool { type == "permission" }
    var isQuestion: Bool { type == "question" }

    /// The AskUserQuestion options, if the hook forwarded any. The server only
    /// guarantees tool_name/tool_input/permission_mode, so this is best-effort:
    /// dig for a `questions[].options[].label` / `.header` shape, else nil.
    var questionText: String? {
        guard case .object(let root)? = payload?.tool_input else { return nil }
        if case .object(let q)? = firstQuestion(root) {
            if case .string(let h)? = q["question"] { return h }
            if case .string(let h)? = q["header"] { return h }
        }
        return nil
    }

    var questionOptions: [String] {
        guard case .object(let root)? = payload?.tool_input,
              case .object(let q)? = firstQuestion(root),
              case .array(let opts)? = q["options"] else { return [] }
        return opts.compactMap { opt in
            if case .object(let o) = opt {
                if case .string(let l)? = o["label"] { return l }
                if case .string(let l)? = o["name"] { return l }
            }
            if case .string(let s) = opt { return s }
            return nil
        }
    }

    private func firstQuestion(_ root: [String: JSONValue]) -> JSONValue? {
        if case .array(let qs)? = root["questions"], let first = qs.first { return first }
        return nil
    }
}

/// One tool invocation in the session's activity ring (server `recent_events`,
/// max 30). `detail` is the flattened command/path/pattern summary (≤160 chars).
struct RecentEvent: Decodable, Identifiable, Equatable {
    let id: String
    let tool_name: String?
    let detail: String?
    let status: String?           // "running" | "done"
    let ts: Double?
}

/// A final assistant text block tailed from the transcript on Stop (server
/// `recent_assistant`, max 5 × 400 chars).
struct RecentAssistant: Decodable, Identifiable, Equatable {
    let id: String
    let text: String?
    let ts: Double?
}

struct LiveSession: Decodable, Identifiable, Equatable {
    let session_id: String
    let provider: String?
    let state: String             // working|needs_permission|question|compacting|done
    let current_tool: String?
    let last_event_ts: Double?
    let cwd: String?
    let transcript_path: String?
    let cli_pid: Int?
    let pending: Pending?
    // Conversation-companion fields (server additions, all additive/optional).
    let last_user_prompt: String?
    let spinner_verb: String?     // Running|Searching|Editing|Delegating|Working
    let recent_events: [RecentEvent]?
    let recent_assistant: [RecentAssistant]?
    // Bridge tagging (bridge-merge-plan §Phase2, server additions, additive):
    // the hook envelope forwards AIOPS_SOURCE / AIOPS_LABEL from the spawning
    // service — e.g. source "whatsapp", label "Support". Absent for terminal
    // sessions and on servers that predate the contract (decodes to nil).
    let source: String?
    let label: String?
    // Registry fusion + cross-session messaging (server additions, all
    // additive/OPTIONAL — a server that predates the CLI session registry simply
    // omits them and every one of these decodes to nil, so this build stays
    // clean against an old server):
    //   name / kind / registry_status  the CLI's own ~/.claude/sessions record
    //   can_message                    the server has verified a message frame
    //                                  can actually be delivered (registry alive
    //                                  ∧ socket present ∧ policy allows) — the
    //                                  ONLY gate the composer trusts
    //   registry_only                  running session the hooks never saw,
    //                                  injected as state:"idle"
    let name: String?
    let kind: String?              // interactive|bg|daemon|daemon-worker
    let registry_status: String?   // busy|shell|idle|waiting
    let can_message: Bool?
    let registry_only: Bool?

    var id: String { session_id }

    static func == (a: LiveSession, b: LiveSession) -> Bool {
        a.session_id == b.session_id && a.state == b.state &&
        a.current_tool == b.current_tool && a.last_event_ts == b.last_event_ts &&
        a.pending?.id == b.pending?.id &&
        a.last_user_prompt == b.last_user_prompt &&
        a.spinner_verb == b.spinner_verb &&
        a.recent_events == b.recent_events &&
        a.recent_assistant == b.recent_assistant &&
        a.source == b.source && a.label == b.label &&
        a.name == b.name && a.kind == b.kind &&
        a.registry_status == b.registry_status &&
        a.can_message == b.can_message && a.registry_only == b.registry_only
    }

    var events: [RecentEvent] { recent_events ?? [] }
    var assistantTail: RecentAssistant? { recent_assistant?.last }

    var isPending: Bool { pending != nil }
    var providerName: String { provider ?? "claude" }

    /// Bridge-tagged session (AIOPS_SOURCE=whatsapp). Counts toward the robot's
    /// state like any other session, but is READ-ONLY in the notch until Phase 3
    /// ships the outbox rule (plan §Phase2 cross-surface delivery rule) — no
    /// respond POSTs into WhatsApp-originated sessions.
    var isBridge: Bool { source == "whatsapp" }

    /// Row title for a bridge session: "WhatsApp · <chat label>".
    var bridgeTitle: String {
        if let l = label, !l.isEmpty { return "WhatsApp · \(l)" }
        return "WhatsApp"
    }

    /// cwd tail (project folder) for the row title.
    var projectName: String {
        guard let cwd = cwd, !cwd.isEmpty else { return "session" }
        return (cwd as NSString).lastPathComponent
    }

    /// Short, stable session tag for the secondary line.
    var shortId: String { String(session_id.prefix(8)) }

    /// The server has verified this session can receive a cross-session message
    /// right now. Absent (old server) == false: never show a composer we can't
    /// back up.
    var canMessage: Bool { can_message == true }

    /// Discovered through the CLI session registry only — running, but the hooks
    /// have never reported on it.
    var isRegistryOnly: Bool { registry_only == true }

    /// Registry-only AND idle: a live terminal with nothing happening in it. The
    /// dashboard lists these; the notch does NOT — it is an attention surface,
    /// and ~15 idle terminals would bury the one session that needs Mark.
    var isNotchHidden: Bool { isRegistryOnly && state == "idle" }

    /// Tab/row title: bridge chat label → the CLI's own session name → the
    /// process-local "AI Ops #N" fallback (the caller owns the number).
    func title(number: Int) -> String {
        if isBridge { return bridgeTitle }
        if let n = name, !n.isEmpty { return n }
        return "AI Ops #\(number)"
    }
}

// A session_update can be a full record OR a removal marker.
private struct RemovalMsg: Decodable {
    let session_id: String
    let removed: Bool?
}
private struct HelloMsg: Decodable {
    let sessions: [LiveSession]
    let ts: Double?
}

// MARK: - Priority state

/// Single glanceable state for the pill, highest priority wins. `error` is not a
/// server session state (the enum is 5-wide) — it is surfaced by the pill by
/// merging AppState account/error state on top of this. Sessions themselves can
/// only reach `attention` (needs_permission/question), `compacting`, `working`,
/// `done`, or `idle`.
enum LiveState: Int, Comparable {
    case idle = 0, done = 1, working = 2, compacting = 3, attention = 4
    static func < (a: LiveState, b: LiveState) -> Bool { a.rawValue < b.rawValue }

    static func from(_ s: String) -> LiveState {
        switch s {
        case "needs_permission", "question": return .attention
        case "compacting": return .compacting
        case "working": return .working
        case "done": return .done
        default: return .idle
        }
    }
}

// MARK: - LiveStore

@MainActor
final class LiveStore: ObservableObject {
    static let shared = LiveStore()

    /// Live sessions keyed by session_id (full upsert per contract).
    @Published private(set) var sessions: [String: LiveSession] = [:]
    @Published private(set) var connected = false

    /// Bumped whenever any session transitions INTO `done` — drives the pill's
    /// 2s green flash without expanding.
    @Published private(set) var doneFlashToken = 0

    /// Respond state so card buttons can disable + show a result. Keyed by
    /// PENDING id, not session id: a session gets a NEW pending id for each new
    /// prompt, so a latched "sent" for prompt A must never suppress a fresh prompt
    /// B on the same session — and a heartbeat update for a still-pending prompt
    /// must not clear the latch (which would re-enable the buttons and allow a
    /// double POST). Pruned to currently-pending ids so it can't grow unbounded.
    @Published private(set) var responding: Set<String> = []
    @Published private(set) var responded: [String: String] = [:]   // pendingId -> "sent" | "error"

    /// Cross-session message state, keyed by SESSION id — unlike respond(), a
    /// message has no server-side prompt identity to key off. `sendStatus` is a
    /// one-line result the composer shows and then drops after a few seconds, so
    /// the row returns to a plain input instead of latching forever.
    @Published private(set) var sending: Set<String> = []
    @Published private(set) var sendStatuses: [String: String] = [:]
    private var sendStatusToken: [String: Int] = [:]
    private var nextSendStatusToken = 1

    // Hooks the NotchController installs for auto-pop / auto-collapse / done-flash.
    var onPendingAppeared: (() -> Void)?
    var onPendingCleared: (() -> Void)?
    var onDoneFlash: (() -> Void)?

    /// Tell the server whether the island is open in front of the user. The
    /// server holds permission prompts for remote answering ONLY while a viewer
    /// is open — island closed means terminals prompt instantly, nothing held
    /// (Mark, 2026-07-20). Fire-and-forget; the server treats absence as closed.
    func setViewerOpen(_ open: Bool) {
        guard let url = URL(string: Config.base + "/api/live/viewer") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["open": open])
        URLSession.shared.dataTask(with: req).resume()
    }

    private var streamTask: Task<Void, Never>?
    private var backoff: Double = 1
    private let sounds = SoundManager.shared

    // Stable per-process session numbering for the "AI Ops #N" label. Assigned
    // in arrival order the first time a session_id is seen; survives removal so
    // a session keeps its number for its whole life.
    private var sessionNumbers: [String: Int] = [:]
    private var nextSessionNumber = 1

    /// The "#N" for a session label. 0 only for ids never seen (defensive).
    func number(for sid: String) -> Int { sessionNumbers[sid] ?? 0 }

    private func assignNumber(_ sid: String) {
        guard sessionNumbers[sid] == nil else { return }
        sessionNumbers[sid] = nextSessionNumber
        nextSessionNumber += 1
    }

    // MARK: Derived

    /// Sessions ordered for the card list: pending first, OLDEST pending on top,
    /// then by most-recent activity. Oldest-first is deliberate: it makes the top
    /// card (and therefore the keyboard target) STABLE — a newly arrived prompt
    /// appends to the bottom instead of jumping to the top under Mark's cursor, so
    /// Return can never approve a just-arrived prompt he hasn't read.
    var ordered: [LiveSession] {
        sessions.values.sorted { a, b in
            if a.isPending != b.isPending { return a.isPending }
            if a.isPending && b.isPending {
                return (a.pending?.received_at ?? 0) < (b.pending?.received_at ?? 0)
            }
            return (a.last_event_ts ?? 0) > (b.last_event_ts ?? 0)
        }
    }

    /// What the NOTCH shows: `ordered` minus registry-only idle sessions. The
    /// registry surfaces every running CLI (~15 here); the island is the
    /// attention surface, so idle strangers stay in the dashboard's Live tab and
    /// out of the grass, the tab strip and the conversation target.
    var notchOrdered: [LiveSession] { ordered.filter { !$0.isNotchHidden } }

    var pendingCount: Int { sessions.values.reduce(0) { $0 + ($1.isPending ? 1 : 0) } }

    /// The single session whose prompt the keyboard shortcut answers: the oldest
    /// pending, which is also the top card. Stable against new prompts arriving.
    var topPending: LiveSession? { ordered.first(where: { $0.isPending }) }

    /// Keyboard target: the oldest pending the notch may actually ANSWER.
    /// Bridge-tagged sessions are read-only here (§Phase2), so the Return/D/Esc
    /// shortcuts skip them rather than firing decisions into a WhatsApp session.
    var topRespondable: LiveSession? { ordered.first(where: { $0.isPending && !$0.isBridge }) }

    var highestPriorityState: LiveState {
        sessions.values.map { LiveState.from($0.state) }.max() ?? .idle
    }

    var workingCount: Int { sessions.values.reduce(0) { $0 + ($1.state == "working" ? 1 : 0) } }

    // MARK: Lifecycle

    func start() {
        guard streamTask == nil else { return }
        streamTask = Task { [weak self] in await self?.runLoop() }
    }

    func stop() {
        streamTask?.cancel()
        streamTask = nil
        connected = false
    }

    private func runLoop() async {
        while !Task.isCancelled {
            do {
                try await stream()
            } catch {
                // network/parse error — fall through to backoff
            }
            connected = false
            if Task.isCancelled { break }
            try? await Task.sleep(for: .seconds(backoff))
            backoff = min(backoff * 2, 30)
        }
    }

    /// One connection's lifetime. Honors the server's `retry: 3000` hint via the
    /// backoff reset on a clean open; a 60s request timeout (no heartbeat/data for
    /// >60s) throws and reconnects, matching the contract's dead-stream rule.
    private func stream() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 60      // stall detector: heartbeat is 25s
        config.timeoutIntervalForResource = .infinity
        // MUST stay false: with waitsForConnectivity=true, a reconnect attempt
        // that hits connection-refused during a brief server-down window makes
        // URLSession.bytes(for:) enter its "wait for connectivity" state and
        // HANG indefinitely — it never fails and never retries when the server
        // returns, so runLoop is stuck inside the call and the client never
        // reconnects (verified: byte loop exits on server kill, the very next
        // bytes(for:) never returns). This reconnect loop OWNS retries via its
        // own backoff, so we want a fast connection-refused throw, not waiting.
        config.waitsForConnectivity = false
        let session = URLSession(configuration: config)
        // A URLSession is retained until explicitly invalidated (Apple docs). This
        // one is minted per connection attempt, and with the server down runLoop
        // reconnects every ≤30s — without this the process would leak a session
        // (and its worker thread) on every attempt, forever. Invalidate on exit.
        defer { session.finishTasksAndInvalidate() }

        var req = URLRequest(url: URL(string: Config.base + "/api/events")!)
        req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        req.setValue("no-cache", forHTTPHeaderField: "Cache-Control")

        let (bytes, resp) = try await session.bytes(for: req)
        guard let http = resp as? HTTPURLResponse, http.statusCode == 200 else {
            throw URLError(.badServerResponse)
        }
        connected = true

        var event = "message"
        var dataLines: [String] = []
        // Reset the reconnect backoff only after the FIRST event actually flushes,
        // not on the 200. A server that accepts then immediately closes (crash-loop
        // after listen(), proxy reset, half-up node during restart) would otherwise
        // reset backoff to 1s on every 200 and hammer reconnects forever — the
        // exponential backoff would never engage in exactly the case it exists for.
        var didFlushEvent = false

        // Process one already-delimited SSE line. An EMPTY line is the record
        // boundary that flushes the accumulated data field(s).
        func processLine(_ line: String) {
            if line.isEmpty {
                if !dataLines.isEmpty {
                    handle(event: event, data: dataLines.joined(separator: "\n"))
                    if !didFlushEvent { didFlushEvent = true; backoff = 1 }
                }
                event = "message"; dataLines = []
                return
            }
            if line.hasPrefix(":") { return }                   // comment / heartbeat
            if line.hasPrefix("event:") {
                event = String(line.dropFirst(6)).trimmingCharacters(in: .whitespaces)
            } else if line.hasPrefix("data:") {
                dataLines.append(String(line.dropFirst(5)).trimmingCharacters(in: .whitespaces))
            }
            // `retry:` and any other field: ignored (backoff is client-owned).
        }

        // Split the raw byte stream on LF ourselves rather than via
        // `bytes.lines`: Foundation's AsyncLineSequence COALESCES consecutive
        // newlines and never yields an empty line, so the SSE blank-line record
        // delimiter would be invisible and `handle` would never fire (sessions
        // stay empty while `connected` is true). Manual splitting preserves the
        // empty line, restoring correct SSE framing. `\r\n` is tolerated by
        // stripping a trailing CR.
        var buf = [UInt8]()
        buf.reserveCapacity(2048)
        for try await byte in bytes {
            if Task.isCancelled { break }
            if byte == 0x0A {                                   // LF → line complete
                if buf.last == 0x0D { buf.removeLast() }        // strip trailing CR
                let line = String(decoding: buf, as: UTF8.self)
                buf.removeAll(keepingCapacity: true)
                processLine(line)
            } else {
                buf.append(byte)
            }
        }
    }

    private func handle(event: String, data: String) {
        guard let bytes = data.data(using: .utf8) else { return }
        switch event {
        case "hello":
            if let hello = try? JSONDecoder().decode(HelloMsg.self, from: bytes) {
                let fresh = Dictionary(uniqueKeysWithValues: hello.sessions.map { ($0.session_id, $0) })
                applySnapshot(fresh)
            }
        case "session_update":
            // Removal form first (it lacks the required SessionPublic fields).
            if let rm = try? JSONDecoder().decode(RemovalMsg.self, from: bytes), rm.removed == true {
                remove(rm.session_id)
                return
            }
            if let s = try? JSONDecoder().decode(LiveSession.self, from: bytes) {
                upsert(s)
            }
        case "accounts_changed":
            // Account usage is owned by AppState's REST poll; nudge a refresh so
            // the notch usage panel reflects a switch/relogin without waiting for
            // the 3-min timer.
            Task { await AppState.shared.loadAccounts() }
        default:
            break
        }
    }

    // MARK: Mutation + transition detection

    private func applySnapshot(_ fresh: [String: LiveSession]) {
        let before = sessions
        // Number new sessions in activity order so a hello snapshot yields
        // deterministic "#N" labels.
        for s in fresh.values.sorted(by: { ($0.last_event_ts ?? 0) < ($1.last_event_ts ?? 0) }) {
            assignNumber(s.session_id)
        }
        sessions = fresh
        for (sid, s) in fresh { detectTransition(old: before[sid], new: s) }
        prunePendingResults()
        reconcilePendingHooks(before: before, after: fresh)
    }

    private func upsert(_ s: LiveSession) {
        let before = sessions
        let old = sessions[s.session_id]
        assignNumber(s.session_id)
        sessions[s.session_id] = s
        detectTransition(old: old, new: s)
        // NB: do NOT clear the respond latch here. It is keyed by pending id and
        // pruned below to currently-pending ids — so a heartbeat update for a
        // still-pending prompt keeps its "sent" latch (no re-enabled buttons / no
        // double POST), while a genuinely new prompt has a new id and is
        // answerable, and a stale HTTP completion that lands after a prompt cleared
        // only writes a now-orphaned key that the next prune drops.
        prunePendingResults()
        reconcilePendingHooks(before: before, after: sessions)
    }

    private func remove(_ sid: String) {
        let before = sessions
        sessions[sid] = nil
        prunePendingResults()
        reconcilePendingHooks(before: before, after: sessions)
    }

    /// Keep the respond latches bounded to prompts that are still pending. Drops
    /// entries for resolved/removed pending ids (also prevents unbounded growth
    /// over a weeks-long process life).
    private func prunePendingResults() {
        let liveIds = Set(sessions.values.compactMap { $0.pending?.id })
        if !responded.isEmpty { responded = responded.filter { liveIds.contains($0.key) } }
        if !responding.isEmpty { responding = responding.filter { liveIds.contains($0) } }
        // Same treatment for the message latches, keyed by session id: a session
        // that goes away takes its composer state with it.
        let liveSids = Set(sessions.keys)
        if !sendStatuses.isEmpty { sendStatuses = sendStatuses.filter { liveSids.contains($0.key) } }
        if !sending.isEmpty { sending = sending.filter { liveSids.contains($0) } }
        if !sendStatusToken.isEmpty { sendStatusToken = sendStatusToken.filter { liveSids.contains($0.key) } }
    }

    /// Sounds + done flash on state edges.
    private func detectTransition(old: LiveSession?, new: LiveSession) {
        let wasPending = old?.isPending ?? false
        if new.isPending && (!wasPending || old?.pending?.id != new.pending?.id) {
            sounds.play(.needsAttention, session: new.session_id)
            sounds.haptic()
        }
        if new.state == "done" && old?.state != "done" {
            sounds.play(.done, session: new.session_id)
            doneFlashToken &+= 1
            onDoneFlash?()
        }
    }

    private func reconcilePendingHooks(before: [String: LiveSession], after: [String: LiveSession]) {
        let had = before.values.contains { $0.isPending }
        let has = after.values.contains { $0.isPending }
        if !had && has { onPendingAppeared?() }
        if had && !has { onPendingCleared?() }
    }

    // MARK: Respond (POST /api/live/:id/respond)

    /// decision: "allow" | "deny" | "ask". Disables the prompt's buttons while in
    /// flight and records the result, keyed by PENDING id. A 404 (already answered
    /// / reaped) latches an error result; a NETWORK failure (timeout / refused)
    /// does NOT latch — it clears the in-flight state so the prompt stays
    /// answerable, since a transient blip is not "expired".
    func respond(sessionId sid: String, pendingId pid: String, decision: String, reason: String? = nil) {
        // §Phase2 cross-surface rule: bridge-tagged (WhatsApp) sessions are
        // read-only in the notch until Phase 3 ships the outbox rule — never
        // POST a decision into one, whatever the UI path that got here.
        guard sessions[sid]?.isBridge != true else { return }
        guard !responding.contains(pid), responded[pid] == nil else { return }
        responding.insert(pid)
        Task { [weak self] in
            let outcome = await API.shared.respond(sessionId: sid, decision: decision, reason: reason)
            guard let self else { return }
            self.responding.remove(pid)
            switch outcome {
            case .sent:            self.responded[pid] = "sent"
            case .alreadyAnswered: self.responded[pid] = "error"
            case .networkError:    break   // leave unlatched → retryable
            }
        }
    }

    func isResponding(_ pid: String) -> Bool { responding.contains(pid) }
    func result(_ pid: String) -> String? { responded[pid] }

    // MARK: Message (POST /api/live/:id/message)

    /// Send a cross-session message into a live CLI session. Guarded three ways:
    /// `can_message` (the server already checked registry liveness, socket and
    /// policy), never a bridge-tagged session (§Phase2 read-only rule, same as
    /// respond), and one in-flight send per session so a double-tap can't post
    /// twice. The outcome becomes a short status line, not a permanent latch —
    /// a message is repeatable, unlike answering a prompt.
    func sendMessage(sessionId sid: String, text: String) {
        let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !body.isEmpty else { return }
        guard let s = sessions[sid], s.canMessage, !s.isBridge else { return }
        guard !sending.contains(sid) else { return }
        sending.insert(sid)
        sendStatuses[sid] = nil
        Task { [weak self] in
            let outcome = await API.shared.sendMessage(sessionId: sid, text: body)
            guard let self else { return }
            self.sending.remove(sid)
            switch outcome {
            case .ok(let receipt):
                switch receipt {
                // Receipt semantics are the CLI's: one only comes back for held /
                // denied / expired, plus a late "delivered" once a held message is
                // approved. An ordinary accepted message produces NO receipt, so
                // nil is the happy path and reads as a plain "Sent".
                case "held":    self.setSendStatus(sid, "Held — session is in bypass mode")
                case "denied":  self.setSendStatus(sid, "Denied by the session")
                case "expired": self.setSendStatus(sid, "Not delivered — the held message expired")
                default:        self.setSendStatus(sid, "Sent")
                }
            case .refused(let code, let message):
                self.setSendStatus(sid, Self.refusalText(code: code, message: message))
            case .networkError:
                self.setSendStatus(sid, "Not sent — server unreachable")
            }
        }
    }

    func isSending(_ sid: String) -> Bool { sending.contains(sid) }
    func sendStatus(_ sid: String) -> String? { sendStatuses[sid] }

    /// Show a result for 4s, then clear it. Token-guarded so a second send's
    /// status is never wiped by the first send's expiry.
    private func setSendStatus(_ sid: String, _ text: String) {
        let token = nextSendStatusToken
        nextSendStatusToken += 1
        sendStatusToken[sid] = token
        sendStatuses[sid] = text
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(4))
            guard let self, self.sendStatusToken[sid] == token else { return }
            self.sendStatuses[sid] = nil
            self.sendStatusToken[sid] = nil
        }
    }

    /// Server refusal → one honest line. NO_SOCKET is the common one and is not
    /// an error Mark can fix from here: the session was started before the CLI's
    /// cross-session messaging gate was on.
    private static func refusalText(code: String, message: String) -> String {
        switch code {
        case "NO_SOCKET": return "No inbox — restart that session to enable messaging"
        case "READONLY":  return "Read-only session"
        case "MANAGED":   return "Managed session — not messageable"
        case "PROTOCOL":  return "Newer peer protocol — AI Ops can't message it yet"
        case "NOT_FOUND": return "Session is gone"
        default:          return message.isEmpty ? "Not sent" : message
        }
    }
}

// MARK: - Age formatting (ms epoch)

func liveAge(_ ms: Double?) -> String {
    guard let ms = ms, ms > 0 else { return "" }
    let secs = Date().timeIntervalSince1970 - ms / 1000.0
    if secs < 5 { return "now" }
    if secs < 60 { return "\(Int(secs))s" }
    let m = Int(secs) / 60
    if m < 60 { return "\(m)m" }
    let h = m / 60
    if h < 24 { return "\(h)h" }
    return "\(h / 24)d"
}
