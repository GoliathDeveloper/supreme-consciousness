// supreme-consciousness coordination panel.
//
// Presentation and interaction layer only: it renders the inbox/outbox/wait
// tokens published by the supreme-consciousness plugin (via the `herdr` shim's
// metadata files), the plugin's agent inventory, and live coordination activity
// (pending work and the transition feed). The in/out chips are the mailbox
// interface: clicking one opens that agent's mailbox (read-only shim
// projection), and clicking an item opens its detail. Clicks otherwise only
// focus panes. It never changes coordination state — the plugin's SQLite store
// stays the source of truth.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { theme, exec, readTextFile, run, home, setBadge, checking } from "herdr";
import { readdir } from "fs/promises";
import { join } from "node:path";

const METADATA = () => `${home()}/.local/state/supreme-consciousness/metadata`;
const SHIM = () => join(home(), ".local", "bin", "herdr");
// (issue 1) on Windows the shim is an extensionless .mjs that cannot be spawned
// directly, so fall back to running it under node when the direct exec fails.
async function herdr(...args) {
  try { return await exec("herdr", args); } catch { return await exec("node", [SHIM(), ...args]); }
}

// token/state prefixes -> semantic theme colors (light and dark themes name the same colors)
const COLOR = {
  blocked: "blocked",
  active: "working",
  queued: "accent",
  done: "done",
  idle: "idle",
};
const STATE_COLOR = {
  completed: "done",
  failed: "blocked",
  paused: "blocked",
  accepted: "working",
  submitted: "working",
  unknown: "blocked",
  queued: "accent",
  cancelled: "idle",
};
const PENDING = new Set(["queued", "unknown", "submitted", "accepted"]);

const clip = (text, n) => {
  const s = String(text ?? "");
  return s.length > n ? `${s.slice(0, Math.max(0, n - 1))}…` : s;
};
const short = (label) => String(label ?? "").replace(/^OC \| /, "");
const scriptPath = (root, name) => `${root ?? `${home()}/Projects/Herdr-A2A`}/scripts/${name}`;
const clock = (ms, seconds) => {
  const d = new Date(Number(ms));
  if (isNaN(d)) return "";
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return seconds ? `${hm}:${String(d.getSeconds()).padStart(2, "0")}` : hm;
};

export default class CoordinationPanel extends View {
  init(props, cx) {
    this.tokens = {};
    this.agents = [];
    this.peers = [];
    this.history = [];
    this.feed = [];
    this.processed = 0;
    this.counts = {};
    this.error = null;
    this.helloStatus = null;
    this.pluginRoot = null;
    this.rename = null; // { sessionId, state, message } — one agent at a time
    this.renameInput = null;
    this.mailbox = null; // { sessionId, box: "inbox"|"outbox" } — one open mailbox
    this.mailboxData = null; // the shim's mailbox projection for the open mailbox
    this.mailboxShowAll = false; // mailbox lists start at the newest few
    this.detail = null; // { id, loading, data, error } — one open request detail
    cx.spawn(async (cx) => {
      while (true) {
        await this.refresh();
        cx.notify();
        await cx.sleep(2000);
      }
    });
  }

  async refresh() {
    try {
      let names = [];
      try {
        // (issue 1) metadata discovery via fs.readdir — `/bin/ls` does not exist on Windows.
        names = (await readdir(METADATA())).filter((n) => n.endsWith(".json") && n !== "peers.json");
      } catch {
        names = [];
      }
      const tokens = {};
      for (const name of names) {
        const raw = await readTextFile(`${METADATA()}/${name}`);
        if (!raw) continue;
        try {
          const data = JSON.parse(raw);
          tokens[data.paneId ?? name.replace(/\.json$/, "")] = data.tokens ?? {};
          // The plugin publishes its own install root with every metadata
          // write — the Hello test and cancel actions run its scripts, so
          // the buttons work wherever the plugin was installed.
          if (data.pluginRoot) this.pluginRoot = data.pluginRoot;
        } catch {}
      }
      this.tokens = tokens;
      this.error = null;
    } catch {
      this.tokens = {};
      this.error = "Coordination metadata unavailable";
    }
    try {
      const inventory = await herdr("agent", "list");
      if (inventory.code !== 0) {
        this.agents = [];
        this.error = `herdr shim failed (${inventory.code}): ${(inventory.stderr || "").slice(0, 200)}`;
      } else {
        this.agents = JSON.parse(inventory.stdout)?.result?.agents ?? [];
      }
    } catch (error) {
      this.agents = [];
      this.error = this.error ?? `Agent inventory unavailable: ${String(error).slice(0, 120)}`;
    }
    // Remote peers: the plugin's refresh loop publishes a name + counts
    // snapshot of its configured SSH peers (never tokens). A missing file or
    // failed read is an empty section, not an error — peers are optional.
    try {
      const listed = await herdr("peers");
      const parsed = JSON.parse(listed.stdout || "{}")?.result;
      this.peers = Array.isArray(parsed?.peers) ? parsed.peers : [];
    } catch {
      this.peers = [];
    }
    try {
      const review = await herdr("review", "24");
      const parsed = JSON.parse(review.stdout || "{}")?.result;
      if (review.code === 0 && parsed) {
        this.history = parsed.requests ?? [];
        this.feed = parsed.feed ?? [];
        this.processed = parsed.processed ?? 0;
        this.counts = parsed.counts ?? {};
      } else {
        this.history = [];
        this.feed = [];
        this.processed = 0;
        this.counts = {};
      }
    } catch {
      this.history = [];
      this.feed = [];
      this.processed = 0;
      this.counts = {};
    }
    // An open mailbox reloads with every refresh tick so its items stay live.
    if (this.mailbox) await this.loadMailbox();
    // Window badge: pending coordination work is visible even when this panel
    // is not on screen. Clear when nothing is owed.
    if (!checking()) {
      const pendingCount = Object.keys(this.pendingWork()).length;
      setBadge(pendingCount > 0 ? `⇄ ${pendingCount}` : null);
    }
  }

  // Pending coordination obligations per session: a queued/unknown/submitted
  // request means the prompt is on its way or the agent is acting; an accepted
  // task means it owes a handback. This is sticky where a session-execution
  // snapshot flickers, so people can see work the snapshots miss.
  pendingWork() {
    const pending = {};
    for (const entry of this.history ?? []) {
      if (!PENDING.has(entry.state)) continue;
      pending[entry.recipientSession] = { state: entry.state, brief: entry.brief, origin: entry.origin, id: entry.id };
    }
    return pending;
  }

  token(paneId, name) {
    const value = this.tokens?.[paneId]?.[name];
    return value ?? "idle 0";
  }

  chip(label, value) {
    const t = theme();
    const color = t[COLOR[String(value ?? "").split(" ")[0]] ?? "idle"];
    const rest = String(value ?? "").split(" ").slice(1).join(" ");
    return h_flex().gap(4).items_center().flex_none()
      .child(div().size(6).rounded(3).flex_none().bg(color))
      .child(div().text_color(t.muted).child(label))
      .child(div().text_color(color).child(rest));
  }

  tokenRow(label, value) {
    return this.chip(label, value);
  }

  // ——— Mailbox: the chips are the interface ———
  //
  // Clicking an agent's in/out chip opens that mailbox inline: the same items
  // the chip counts (the shim's read-only `herdr mailbox` projection — work
  // orders, receipts, handbacks, remote placeholders). Clicking an item opens
  // its detail (`herdr request`): the local store history, or a remote
  // request's cached SSH receipt. The mod never touches the store itself.

  openMailbox(agent, box, cx) {
    const sessionId = agent.sessionId ?? agent.agent_session?.value;
    if (!sessionId) return;
    if (this.mailbox && this.mailbox.sessionId === sessionId && this.mailbox.box === box) {
      this.mailbox = null;
      this.mailboxData = null;
      this.detail = null;
      cx?.notify();
      return;
    }
    this.mailbox = { sessionId, box };
    this.mailboxData = null;
    this.mailboxShowAll = false;
    this.detail = null;
    this.loadMailbox();
    cx?.notify();
  }

  async loadMailbox() {
    const target = this.mailbox;
    if (!target) return;
    try {
      const res = await herdr("mailbox", target.sessionId);
      if (this.mailbox !== target) return;
      const parsed = JSON.parse(res.stdout || "{}")?.result;
      this.mailboxData = res.code === 0 && parsed ? parsed : { error: clip((res.stderr || `exit ${res.code}`), 140) };
    } catch (error) {
      if (this.mailbox === target) this.mailboxData = { error: clip(String(error), 140) };
    }
    // No cx.notify() here: a click's cx is invalid after the await, and async
    // repaints come from the refresh loop — the same rule runHello follows.
  }

  openDetail(id, cx) {
    if (this.detail?.id === id) {
      this.detail = null;
      cx?.notify();
      return;
    }
    this.detail = { id, loading: true, data: null, error: null };
    cx?.notify();
    // Synchronous cx use only — after the exec resolves the click's cx is long
    // invalid; the refresh loop repaints the loaded detail within its tick.
    herdr("request", id).then((res) => {
      if (this.detail?.id !== id) return;
      let parsed = null;
      try { parsed = JSON.parse(res.stdout || "{}")?.result; } catch {}
      if (res.code === 0 && parsed && !parsed.error) this.detail = { id, loading: false, data: parsed, error: null };
      else this.detail = { id, loading: false, data: null, error: clip(parsed?.error || (res.stderr || `exit ${res.code}`), 140) };
    }).catch((error) => {
      if (this.detail?.id !== id) return;
      this.detail = { id, loading: false, data: null, error: clip(String(error), 140) };
    });
  }

  mailboxItems() {
    const box = this.mailbox?.box;
    const data = this.mailboxData;
    if (!box || !data || data.error) return [];
    const items = box === "inbox" ? (data.inbox ?? []) : [...(data.outbox ?? []), ...(data.remote ?? [])];
    return [...items].sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0));
  }

  mailboxItemRow(item, index) {
    const t = theme();
    const color = t[STATE_COLOR[item.state] ?? "idle"] ?? t.idle;
    const open = this.detail?.id === item.id;
    const remote = item.kind === "remote";
    const row = h_flex().gap(5).items_center().p(5).rounded(5).bg(t.canvas)
      // The mailbox legitimately contains the same request twice (the work
      // order and its handback are two pieces of mail), so the element id must
      // be unique per instance, not per request — gpui rejects duplicate ids.
      .id(`mail-${index}-${item.id?.slice(0, 8)}`)
      .on_click((_e, cx) => this.openDetail(remote && item.remoteRequest ? item.remoteRequest : item.id, cx))
      .child(div().size(6).rounded(3).flex_none().bg(color))
      .child(div().text_color(t.dim).flex_none().child(clock(item.updatedAt, true)))
      .child(div().text_color(t.foreground).flex_1().child(clip(item.brief ?? `${remote ? "remote" : item.kind} ${item.id?.slice(0, 8)}`, 88)))
      .when(remote, (el) => el.child(div().text_color(t.dim).flex_none().child(`⇄ ${clip(item.recipient, 14)}`)))
      .child(div().text_color(color).flex_none().child(item.state));
    const card = open ? this.detailCard() : null;
    return v_flex().gap(2).child(row).when(Boolean(card), (el) => el.child(card));
  }

  detailCard() {
    const t = theme();
    const detail = this.detail;
    if (!detail) return null;
    if (detail.loading) return div().text_color(t.dim).child("loading details…");
    if (detail.error) return div().text_color(t.blocked).child(clip(`details unavailable: ${detail.error}`, 150));
    const data = detail.data ?? {};
    if (data.remote) {
      const history = data.history ?? {};
      const request = history.request ?? {};
      const result = (history.results ?? [])[0] ?? {};
      return v_flex().gap(2).p(6).rounded(5).bg(t.canvas)
        .child(div().text_color(t.foreground).child(clip(request.text ?? data.remote.operationId, 220)))
        .child(h_flex().gap(6).items_center()
          .child(div().text_color(t.dim).child(`⇄ ${data.remote.peerId}`))
          .child(div().text_color(t[STATE_COLOR[request.state] ?? "idle"] ?? t.idle).child(request.state ?? data.remote.operationState)))
        .when(Boolean(result.summary), (el) => el.child(div().text_color(t.done).child(clip(`→ ${result.summary}`, 200))));
    }
    const request = data.request ?? {};
    const color = t[STATE_COLOR[request.state] ?? "idle"] ?? t.idle;
    const transitions = (data.audit ?? []).map((step) => `${step.actor}:${step.transition}`);
    return v_flex().gap(2).p(6).rounded(5).bg(t.canvas)
      .child(div().text_color(t.foreground).child(clip(request.brief ?? request.id, 220)))
      .child(h_flex().gap(6).items_center()
        .child(div().text_color(t.dim).child(`${clip(request.origin, 18)} → ${clip(request.recipient, 18)}`))
        .child(div().text_color(color).child(request.state)))
      .when(Boolean(request.summary), (el) => el.child(div().text_color(color).child(clip(`→ ${request.summary}`, 200))))
      .when(transitions.length > 0, (el) => el.child(div().text_color(t.dim).text_size(10.5).child(transitions.join(" → "))));
  }

  mailboxSection() {
    const t = theme();
    const target = this.mailbox;
    if (!target) return null;
    if (!this.mailboxData) return div().text_color(t.dim).child("opening mailbox…");
    if (this.mailboxData.error) return div().text_color(t.blocked).child(clip(`mailbox unavailable: ${this.mailboxData.error}`, 150));
    const items = this.mailboxItems();
    const shown = this.mailboxShowAll ? items : items.slice(0, 10);
    return v_flex().gap(2).pt(1)
      .child(div().text_color(t.dim).child(`${target.box} · ${items.length} item${items.length === 1 ? "" : "s"} — click one for details`))
      .when(items.length === 0, (el) => el.child(div().text_color(t.dim).child("empty")))
      .when(items.length > 0, (el) => el.children(shown.map((item, index) => this.safe(`mail ${item.id?.slice(0, 8)}`, () => this.mailboxItemRow(item, index)))))
      .when(items.length > shown.length, (el) => el.child(div().id("mail-more").text_color(t.accent)
        .on_click((_e, cx) => { this.mailboxShowAll = true; cx?.notify(); })
        .child(`show all ${items.length}`)));
  }

  // ——— Rename: the human names their agents ———
  //
  // The ✎ affordance opens an inline input; saving shells out to the plugin's
  // scripts/set-nickname.mjs (the mod never touches the store itself, same
  // rule as the hello buttons). Nicknames are per machine's coordination DB,
  // keyed by the agent's session id. Click handlers pass their cx so state
  // changes repaint immediately, exactly like the win98 dialog buttons.

  startRename(agent, cx) {
    const sessionId = agent.agent_session?.value;
    if (!sessionId) return;
    this.rename = { sessionId, state: "editing", message: null };
    this.renameInput = InputState.new({ placeholder: "nickname" });
    this.renameInput.set_value(String(agent.nickname ?? short(agent.name ?? "")));
    this.renameInput.on("change", (_e, notifyCx) => {
      if (this.rename) this.rename = { ...this.rename, message: null };
      notifyCx.notify();
    });
    cx?.notify();
  }

  cancelRename(cx) {
    this.rename = null;
    this.renameInput = null;
    cx?.notify();
  }

  saveRename(cx) {
    const target = this.rename?.sessionId;
    const name = String(this.renameInput?.value() ?? "").trim();
    if (!target) return;
    if (!name) {
      this.rename = { sessionId: target, state: "editing", message: "type a name first" };
      cx?.notify();
      return;
    }
    this.rename = { sessionId: target, state: "saving", message: null };
    cx?.notify();
    exec("node", [scriptPath(this.pluginRoot, "set-nickname.mjs"), target, name]).then((res) => {
      if (res.code === 0) {
        this.refresh().then(() => { this.cancelRename(cx); }).catch(() => this.cancelRename(cx));
      } else {
        const reason = (res.stderr || "").split("\n").find((l) => l.startsWith("Refusing")) ?? (res.stderr || "").split("\n").find(Boolean) ?? `exit ${res.code}`;
        this.rename = { sessionId: target, state: "editing", message: clip(reason, 100) };
        cx?.notify();
      }
    }).catch((error) => {
      this.rename = { sessionId: target, state: "editing", message: clip(`rename failed: ${String(error).slice(0, 110)}`, 130) };
      cx?.notify();
    });
  }

  renameEditor(agent) {
    const t = theme();
    if (!this.rename) return null;
    const busy = this.rename.state === "saving";
    const editing = this.rename.state === "editing" || busy;
    if (!editing) return null;
    const tooLong = String(this.renameInput?.value() ?? "").length > 80;
    const field = div().flex_1().child(Input.new(this.renameInput)
      .id(`rename-${agent.pane_id?.slice(0, 8)}`).h(24).px(7).bg(t.canvas)
      .border(1).border_color(t.border).rounded(5).text_size(11.5).text_color(t.foreground));
    const save = div().id("rename-save").px(8).py(3).rounded(5).bg(t.canvas)
      .text_color(busy ? t.dim : t.done)
      .on_click((_e, cx) => { if (!busy) this.saveRename(cx); })
      .child(busy ? "saving…" : "save");
    const cancel = div().id("rename-cancel").px(8).py(3).rounded(5).bg(t.canvas)
      .text_color(t.dim)
      .on_click((_e, cx) => this.cancelRename(cx))
      .child("cancel");
    const row = h_flex().gap(6).items_center().child(field).child(save).child(cancel);
    const tooLongLine = div().text_color(t.blocked).child("name too long — max 80 characters");
    const message = this.rename.message ? div().text_color(t.blocked).child(clip(this.rename.message, 110)) : null;
    return v_flex().gap(4).pt(2)
      .child(row)
      .when(tooLong, (el) => el.child(tooLongLine))
      .when(Boolean(message), (el) => el.child(message));
  }

  agentRow(agent, pending) {
    const t = theme();
    const pane = agent.pane_id;
    const sessionId = agent.sessionId ?? agent.agent_session?.value;
    const busy = agent.agent_status === "working";
    const work = pending[sessionId];
    const active = busy || Boolean(work);
    const conflict = Number(agent.conflict ?? 0) > 1;
    const ambiguous = Number(agent.ambiguous ?? 0) > 1;
    // Two status sources, shown when they disagree: the merged truth (TUI
    // signal + server execution map) and the TUI's own 7501 signal, which
    // stays idle for server-initiated turns — Herdr's native list reads only
    // that signal, which is why the two UIs disagree during coordination.
    const tuiIdle = agent.agent_status === "working" && agent.tui_status && agent.tui_status !== "working";
    const statusText = tuiIdle ? `working · tui reports ${agent.tui_status}` : work && !busy ? "coordination" : agent.agent_status ?? "unknown";
    const workLine = work
      ? div().text_color(t.working).child(clip(`↳ ${work.state === "accepted" ? "owed handback" : work.state}: ${work.brief}`, 120))
      : null;
    const conflictLine = conflict
      ? div().text_color(t.blocked).child(`⚠ this conversation is open in ${agent.conflict} panes — close the duplicate; coordination pauses until then`)
      : null;
    const ambiguousLine = ambiguous
      ? div().text_color(t.blocked).child(`⚠ ${agent.ambiguous} recent sessions share this pane's directory — the binding is a guess until its next turn re-binds it (or remove the orphaned session)`)
      : null;
    return v_flex().id(`agent-${pane}`).gap(4).p(8).rounded(6).bg(t.canvas)
      // API-only agents have no Herdr terminal to focus.
      .when(Boolean(agent.terminal_id) && !String(agent.terminal_id).startsWith("api-"),
        (el) => el.on_click(() => run("agent.focus", { terminal: agent.terminal_id })))
      .child(h_flex().gap(6).items_center()
        .child(div().size(7).rounded(4).flex_none().bg(active ? t.working : t.idle))
        .child(div().flex_1().text_color(t.foreground).child(short(agent.nickname || agent.name || agent.cwd || pane)))
        .child(div().id(`rename-open-${pane?.slice(0, 24)}`).px(5).rounded(4).text_color(t.muted)
          .on_click((_e, cx) => { cx.stop_propagation(); this.startRename(agent, cx); })
          .child("✎"))
        .child(div().text_color(active ? t.working : t.dim).child(statusText)))
      .when(Boolean(conflictLine), el => el.child(conflictLine))
      .when(Boolean(ambiguousLine), el => el.child(ambiguousLine))
      .when(Boolean(workLine), el => el.child(workLine))
      .when(Boolean(this.rename && this.rename.sessionId === sessionId), (el) => el.child(this.renameEditor(agent)))
      .child(h_flex().gap(12)
        .child(div().id(`chip-in-${pane?.slice(0, 24)}`).child(this.tokenRow("in", this.token(pane, "herdr_inbox")))
          .when(Boolean(sessionId), (el) => el.on_click((_e, cx) => { cx.stop_propagation(); this.openMailbox(agent, "inbox", cx); })))
        .child(div().id(`chip-out-${pane?.slice(0, 24)}`).child(this.tokenRow("out", this.token(pane, "herdr_outbox")))
          .when(Boolean(sessionId), (el) => el.on_click((_e, cx) => { cx.stop_propagation(); this.openMailbox(agent, "outbox", cx); })))
        .child(this.tokenRow("wait", this.token(pane, "herdr_wait"))))
      .when(Boolean(this.mailbox && this.mailbox.sessionId === sessionId), (el) => el.child(this.mailboxSection()));
  }

  peerRow(p) {
    const t = theme();
    // The plugin refreshes this snapshot every few seconds; an old checkedAt
    // means the coordinating service is quiet (stopped or asleep), not that
    // the peer went away — show that honestly instead of a fake offline.
    const stale = !p.checkedAt || (Date.now() - Number(p.checkedAt)) > 30_000;
    const online = p.error == null && p.agents !== undefined && !stale;
    const dot = online ? t.done : p.error ? t.blocked : t.idle;
    const status = p.error ? clip(p.error, 90)
      : p.agents !== undefined ? `${p.agents} agent${p.agents === 1 ? "" : "s"} reachable`
      : stale ? "snapshot stale — service quiet" : "checking…";
    return v_flex().id(`peer-${p.id}`).gap(3).p(8).rounded(6).bg(t.canvas)
      .child(h_flex().gap(6).items_center()
        .child(div().size(7).rounded(4).flex_none().bg(dot))
        .child(div().flex_1().text_color(t.foreground).child(p.id))
        .child(div().text_color(p.error ? t.blocked : online ? t.done : t.dim).child(status)))
      .child(div().text_color(t.dim).text_size(10.5).child(clip(p.sshTarget, 70)));
  }

  // ——— Hello test: round-robin greeting across all live agents ———
  //
  // The ▶ button shells out to scripts/hello-test.mjs (the mod itself never
  // mutates the store); the watch below renders the legs of the latest run
  // live from the same review projection, keyed on idempotencyKey "hello-*".

  runHello() {
    const t = theme();
    this.helloStatus = { text: "starting hello round…", color: t.dim };
    exec("node", [`${this.pluginRoot ?? `${home()}/Projects/Herdr-A2A`}/scripts/hello-test.mjs`]).then((res) => {
      const lines = (res.stdout || "").split("\n").filter(Boolean);
      if (res.code === 0) {
        this.helloStatus = { text: clip(lines[1] ?? lines[0] ?? "hello round enqueued", 150), color: t.done };
      } else {
        const reason = (res.stderr || "").split("\n").find((l) => l.startsWith("Refusing")) ?? (res.stderr || "").split("\n").find(Boolean) ?? `exit ${res.code}`;
        this.helloStatus = { text: clip(reason, 150), color: t.blocked };
      }
    }).catch((error) => {
      this.helloStatus = { text: clip(`hello test failed: ${String(error).slice(0, 130)}`, 150), color: t.blocked };
    });
  }

  // Clear every in-flight hello leg so the guard allows a fresh round. Shells
  // out to scripts/hello-cancel.mjs — the mod never touches the store itself.
  cancelHello() {
    const t = theme();
    this.helloStatus = { text: "cancelling in-flight hello legs…", color: t.dim };
    exec("node", [`${this.pluginRoot ?? `${home()}/Projects/Herdr-A2A`}/scripts/hello-cancel.mjs`]).then((res) => {
      const lines = (res.stdout || "").split("\n").filter(Boolean);
      const colour = res.code === 0 ? t.done : t.blocked;
      this.helloStatus = { text: clip(lines.find((l) => /cancelled|nothing|failed/.test(l)) ?? lines[0] ?? `exit ${res.code}`, 150), color: colour };
    }).catch((error) => {
      this.helloStatus = { text: clip(`cancel failed: ${String(error).slice(0, 130)}`, 150), color: t.blocked };
    });
  }

  // Legs of the newest hello run plus a one-line verdict. Grouping key is the
  // idempotencyKey prefix "hello-<run>-leg<n>"; runs sort by their base36 stamp.
  helloRun() {
    const legs = (this.history ?? [])
      .filter((e) => typeof e.key === "string" && e.key.startsWith("hello-"))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    if (!legs.length) return null;
    const run = legs[legs.length - 1].key.replace(/-leg\d+$/, "");
    const round = legs.filter((e) => e.key.startsWith(`${run}-leg`)).map((e) => ({
      ...e, n: Number(e.key.match(/-leg(\d+)$/)?.[1] ?? 0), total: Number(run.match(/^hello-/) ? legs.filter(l => l.key.startsWith(`${run}-leg`)).length : 0),
    }));
    const total = round.length;
    // A round that traversed every leg DID its job — deviations are quality
    // findings the guard caught, not failures. The verdict says both.
    const deviations = round.filter((l) => l.state === "completed" && l.validation === "rejected");
    const completed = round.filter((l) => l.state === "completed" && l.validation !== "rejected").length;
    const inFlight = round.find((l) => PENDING.has(l.state));
    const cancelled = round.find((l) => l.state === "cancelled");
    const failed = round.find((l) => l.state === "failed");
    // Legs 2+ exist only once earlier hops relay them, so the round's full
    // size is taken from the briefs ("leg n/N"), never from what's visible yet.
    const expected = Math.max(...round.map((l) => Number(l.brief?.match(/leg \d+\/(\d+)/)?.[1] ?? 0)), total);
    const runName = run.replace(/^hello-/, "");
    const allConcluded = expected > 0 && !inFlight && completed + deviations.length >= expected;
    let verdict;
    if (allConcluded && deviations.length === 0)
      verdict = { text: `run ${runName}: all ${expected} agents greeted each other ✓`, color: theme().done };
    else if (allConcluded)
      verdict = { text: `run ${runName}: all ${expected} legs traversed · guard caught ${deviations.length} deviation${deviations.length > 1 ? "s" : ""} (${deviations.map(l => "leg " + l.n).join(", ")})`, color: theme().working };
    else if (cancelled)
      verdict = { text: `run ${runName}: leg ${cancelled.n} cancelled — press ▶ for a fresh round`, color: theme().dim };
    else if (failed)
      verdict = { text: `run ${runName}: leg ${failed.n} failed — see History for the reason`, color: theme().blocked };
    else if (inFlight)
      verdict = { text: `run ${runName}: leg ${inFlight.n}/${expected} in flight (${inFlight.state})`, color: theme().working };
    else
      verdict = { text: `run ${runName}: leg ${Math.min(completed + deviations.length + 1, expected)}/${expected}`, color: theme().working };
    return { run, legs: round, verdict, deviations };
  }

  helloSection() {
    const t = theme();
    const run = this.helloRun();
    const header = h_flex().gap(6).items_center().pt(4)
      .child(div().font_weight(600).text_color(t.foreground).child("Hello test"))
      .child(div().flex_1())
      .child(div().id("hello-cancel").px(8).py(3).rounded(5).bg(t.canvas).text_color(t.dim)
        .on_click(() => this.cancelHello())
        .child("✕ cancel"))
      .child(div().id("hello-run").px(8).py(3).rounded(5).bg(t.canvas).text_color(t.foreground)
        .on_click(() => this.runHello())
        .child("▶ say hello"));
    const status = this.helloStatus
      ? div().text_color(this.helloStatus.color).child(this.helloStatus.text)
      : div().text_color(t.dim).child("round-robin greeting across all live agents — click to run");
    return v_flex().id("hello-test").gap(4)
      .child(header)
      .child(status)
      .when(Boolean(run), (el) => el.child(div().text_color(run.verdict.color).child(run.verdict.text)))
      .when(Boolean(run), (el) => el.children(run.legs.map((leg) => {
        const rejected = leg.state === "completed" && leg.validation === "rejected";
        const color = rejected ? t.blocked : (t[STATE_COLOR[leg.state] ?? "idle"] ?? t.idle);
        return v_flex().id(`hello-${leg.id?.slice(0, 8)}`).gap(2).p(6).rounded(5).bg(t.canvas)
          .child(h_flex().gap(5).items_center()
            .child(div().size(6).rounded(3).flex_none().bg(color))
            .child(div().text_color(t.dim).flex_none().child(clock(leg.updatedAt, true)))
            .child(div().text_color(t.foreground).flex_1().child(`leg ${leg.n}: ${clip(short(leg.origin), 22)} → ${clip(short(leg.recipient), 22)}`))
            .child(div().text_color(color).flex_none().child(rejected ? "completed · rejected" : leg.state)))
          .when(Boolean(leg.summary), (row) => row.child(div().text_color(rejected ? t.blocked : color).child(clip(`→ ${leg.summary}`, 130))));
      })));
  }

  // One broken section must not take the whole panel down: the caught error
  // renders inline so the failure is visible instead of a frozen frame.
  safe(label, build) {
    try { return build(); } catch (error) {
      const stack = String(error?.stack ?? error).replace(/\n+/g, " | ").slice(0, 260);
      return div().text_color(theme().blocked).child(`${label}: ${stack}`);
    }
  }

  render() {
    const t = theme();
    const list = this.agents ?? [];
    const peers = this.peers ?? [];
    const feed = this.feed ?? [];
    const pending = this.pendingWork();
    const header = h_flex().gap(6).items_center()
      .child(div().font_weight(600).text_color(t.foreground).child("Coordination"))
      .child(div().flex_1())
      .child(div().text_color(t.dim).child(`${list.length} agent${list.length === 1 ? "" : "s"} · processed ${this.processed ?? 0}`));

    return v_flex().id("coordination-panel").size_full().overflow_y_scroll().p(10).gap(8).bg(t.surface).text_size(11.5)
      .child(header)
      .when(Boolean(this.error), (el) => el.child(div().text_color(t.blocked).child(this.error)))
      .when(list.length === 0 && !this.error, (el) => el.child(div().text_color(t.dim).child("No OpenCode agents reported by the herdr shim")))
      .when(list.length > 0, (el) => el.children(list.map(a => this.safe(`agentRow ${a.pane_id?.slice(0, 8)}`, () => this.agentRow(a, pending)))))
      .child(h_flex().gap(6).items_center().pt(4)
        .child(div().font_weight(600).text_color(t.foreground).child("Remote peers"))
        .child(div().flex_1())
        .child(div().text_color(t.dim).child(`${peers.length} configured`)))
      .when(peers.length === 0, (el) => el.child(div().text_color(t.dim).child("No SSH peers — cross-machine agents appear here once peers.json is configured")))
      .when(peers.length > 0, (el) => el.children(peers.map(p => this.safe(`peer ${p.id}`, () => this.peerRow(p)))))
      .child(h_flex().gap(6).items_center().pt(4)
        .child(div().font_weight(600).text_color(t.foreground).child("Now"))
        .child(div().flex_1())
        .child(div().text_color(t.dim).child("live transitions")))
      .when(feed.length === 0, (el) => el.child(div().text_color(t.dim).child("Nothing yet — transitions appear as agents coordinate")))
      .when(feed.length > 0, (el) => el.children(feed.slice(0, 6).map(step => this.safe(`feed ${step.transition}`, () => h_flex().gap(5).items_center()
        .child(div().text_color(t.dim).flex_none().child(clock(step.at, true)))
        .child(div().text_color(t.muted).flex_1().child(clip(short(step.actor), 26)))
        .child(div().text_color(t.foreground).child(step.transition))
        .child(div().text_color(t.dim).flex_none().child(step.request?.slice(0, 8) ?? ""))))))
      .child(this.safe("hello", () => this.helloSection()))
      .child(h_flex().gap(4).items_center().child(div().text_color(t.dim).child("Click an agent to focus it, an in/out chip to open its mailbox, an item for details")));
  }
}
