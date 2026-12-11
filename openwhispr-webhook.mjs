#!/usr/bin/env node
// OpenWhispr Webhook: POST finished OpenWhispr meeting notes to a webhook URL
// (n8n, Zapier, Make, your own endpoint). With OpenWhispr's meeting audit log on
// (profile/), launchd starts it when a recording starts or stops; otherwise every
// few minutes (see install.sh). It sends what's finished and quits.
// Settings live in the .env next to this file.
//
//   node openwhispr-webhook.mjs              normal run (what launchd starts)
//   node openwhispr-webhook.mjs --check      self-test: OpenWhispr, webhook, call log, meeting events
//   node openwhispr-webhook.mjs --dry-run    show what would be sent; send nothing
//   node openwhispr-webhook.mjs --send <id>  send one note now, even if it was sent before or is older
//                                            than the first run
//
// Only notes created after the first run are sent automatically, so installing it
// never sends your existing meetings (unless NOT_BEFORE says so).
//
// A note counts as finished once its recording stopped and OpenWhispr has saved the
// final transcript and speaker labels (seconds after the stop; the run waits for it),
// or, without the audit log, once it has been unchanged for SETTLE_MINUTES.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, writeFile, rename, readdir, stat, open, mkdtemp, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = "1.1.0";
const exec = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const OW_CLI = process.env.OPENWHISPR_CLI || join(HERE, "node_modules/@openwhispr/cli/dist/index.js");
const OW_DATA = process.env.OPENWHISPR_DATA_DIR || join(homedir(), "Library/Application Support/open-whispr");
const STATE_PATH = process.env.OPENWHISPR_WEBHOOK_STATE || join(HERE, "state.json");
const CALL_APP = process.env.OPENWHISPR_CALL_LOOKUP || join(HERE, "call-lookup/OpenWhispr Call Lookup.app");
const MANAGED_PREFS = process.env.OPENWHISPR_MANAGED_PREFS || "/Library/Managed Preferences/com.gizmolabs.openwhispr.plist";
const UUID_NAMESPACE = "6f1c2b0e-5a7d-4c3e-9b8a-0d4e2f1a7c55";
const CORE_DATA_EPOCH = 978307200; // 2001-01-01T00:00:00Z in unix seconds
// After a stop, OpenWhispr transcribes the last audio, saves the note, then runs
// speaker detection in a helper (sidecar-pids/diarization.pid) and saves again.
const POLL_MS = 2_000;
const QUIET_AFTER_STOP_MS = 10_000; // no note save and no speaker detection for this long
const FINAL_SAVE_WAIT_MS = 60_000; // expect OpenWhispr's post-stop save within this
const MAX_AFTER_STOP_MS = 30 * 60_000; // send anyway if it's still busy after this
const RETRY_MS = 60_000;
const MAX_TRIES = 5; // per run; the next run (recording event or timer) tries again
const MAX_RUN_MS = 2 * 3_600_000;

try { process.loadEnvFile(process.env.OPENWHISPR_WEBHOOK_ENV || join(HERE, ".env")); }
catch (e) { if (e.code !== "ENOENT") throw e; }

const env = (key, fallback = "") => (process.env[key] ?? "").trim() || fallback;
const cfg = {
  webhookUrl: env("WEBHOOK_URL"),
  webhookSecret: env("WEBHOOK_SECRET"),
  webhookHeaders: env("WEBHOOK_HEADERS"),
  noteTypes: env("NOTE_TYPES", "meeting").split(",").map((s) => s.trim()).filter(Boolean),
  settleMinutes: Number(env("SETTLE_MINUTES", "10")),
  notBefore: env("NOT_BEFORE"),
  selfLabel: env("SELF_LABEL", "Me"),
  recordedBy: env("RECORDED_BY"),
  defaultCallingCode: env("DEFAULT_CALLING_CODE", "+31"),
  callLog: env("CALL_LOG", "on") !== "off",
  auditDir: env("AUDIT_DIR", "/Users/Shared/openwhispr-audit"),
};

const argv = process.argv.slice(2);
const CHECK = argv.includes("--check");
const CHECK_CALLS = argv.includes("--check-calls"); // used by install.sh
const DRY_RUN = argv.includes("--dry-run");
const SEND_ID = argv.includes("--send") ? argv[argv.indexOf("--send") + 1] : null;

const log = (...a) => console.log(new Date().toISOString(), ...a);
const warn = (...a) => console.error(new Date().toISOString(), "WARN", ...a);

// ───────────────────────── helpers ─────────────────────────

function uuidv5(name) {
  const ns = Buffer.from(UUID_NAMESPACE.replace(/-/g, ""), "hex");
  const h = createHash("sha1").update(Buffer.concat([ns, Buffer.from(name, "utf8")])).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

// OpenWhispr stores SQLite CURRENT_TIMESTAMP strings ("2026-12-09 09:48:58"), which are UTC.
function parseUtc(s) {
  if (!s) return null;
  const str = String(s);
  const d = /[zZ]|[+-]\d\d:?\d\d$/.test(str) ? new Date(str) : new Date(str.replace(" ", "T") + "Z");
  return Number.isNaN(d.getTime()) ? null : d;
}

function parseJson(v) {
  if (typeof v !== "string") return v;
  try { return JSON.parse(v); } catch { return null; }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CALLING_CODES = { nl: "31", be: "32", de: "49", fr: "33", gb: "44", uk: "44", ie: "353", lu: "352", us: "1", ca: "1", es: "34", pt: "351", it: "39", ch: "41", at: "43", dk: "45", se: "46", no: "47", fi: "358", pl: "48", cz: "420" };

function toE164(raw, callingCode) {
  const s = String(raw ?? "").trim();
  if (!s || s.includes("@")) return null;
  const d = s.replace(/\D/g, "");
  if (d.length < 6) return null;
  if (s.startsWith("+")) return "+" + d;
  if (d.startsWith("00")) return "+" + d.slice(2);
  const cc = String(callingCode ?? "").replace(/\D/g, "");
  if (cc && d.startsWith(cc) && d.length >= cc.length + 9) return "+" + d;
  return "+" + cc + d.replace(/^0+/, "");
}

// ───────────────────────── state ─────────────────────────

async function loadState() {
  try {
    const s = JSON.parse(await readFile(STATE_PATH, "utf8"));
    return { since: new Date().toISOString(), sent: {}, stopped: {}, recording: {}, audit: {}, ...s };
  } catch (e) {
    if (e.code === "ENOENT") return { since: new Date().toISOString(), sent: {}, stopped: {}, recording: {}, audit: {} };
    throw e;
  }
}

async function saveState(state) {
  if (DRY_RUN) return;
  const tmp = `${STATE_PATH}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  await rename(tmp, STATE_PATH);
}

// ───────────────────────── OpenWhispr (official CLI, local desktop bridge) ─────────────────────────

async function ow(args, { allowFail = false } = {}) {
  try {
    const { stdout } = await exec(process.execPath, [OW_CLI, ...args], {
      env: { ...process.env, OPENWHISPR_BACKEND: "local" },
      maxBuffer: 256 * 1024 * 1024,
      timeout: 60_000,
    });
    return JSON.parse(stdout);
  } catch (e) {
    if (allowFail) return { __error: e, stdout: e.stdout };
    throw new Error(`openwhispr ${args.join(" ")} failed (exit ${e.code}): ${(e.stderr || e.message).trim()}`);
  }
}

async function owReachable() {
  const r = await ow(["doctor", "--format", "json"], { allowFail: true });
  return Boolean((r.__error ? parseJson(r.stdout) : r)?.local?.reachable);
}

async function owFullNote(id) {
  const note = await ow(["--local", "notes", "get", String(id), "--format", "json"]);
  if (note.transcript === undefined) {
    const t = await ow(["--local", "notes", "get", String(id), "--transcript", "--format", "json"]);
    note.transcript = t.transcript ?? null;
  }
  return note;
}

function segmentsOf(note) {
  const v = parseJson(note.transcript);
  return Array.isArray(v) ? v.filter((s) => s && typeof s === "object") : null;
}

function participantsOf(raw) {
  const list = parseJson(raw);
  if (!Array.isArray(list)) return [];
  return list.map((p) => {
    if (typeof p === "string") return EMAIL_RE.test(p) ? { email: p.toLowerCase(), name: null, self: false } : { email: null, name: p, self: false };
    const email = [p?.email, p?.emailAddress, p?.address].find((e) => typeof e === "string" && EMAIL_RE.test(e));
    return {
      email: email ? email.toLowerCase() : null,
      name: p?.displayName ?? p?.name ?? null,
      self: p?.self === true || p?.isSelf === true,
      responseStatus: p?.responseStatus ?? null,
    };
  }).filter((p) => p.email || p.name);
}

function noteTiming(note, segs) {
  const created = parseUtc(note.created_at) ?? new Date();
  const epoch = (segs ?? []).map((s) => s.timestamp).filter((t) => typeof t === "number" && t > 1e9);
  const start = epoch.length ? new Date(Math.min(created.getTime(), ...epoch)) : created;
  let durSec = Number(note.audio_duration_seconds) || 0;
  if (epoch.length) durSec = Math.max(durSec, (Math.max(...epoch) - start.getTime()) / 1000);
  else if (segs?.length) durSec = Math.max(durSec, ...segs.map((s) => (typeof s.timestamp === "number" ? s.timestamp : 0)));
  return { start, end: new Date(start.getTime() + durSec * 1000), durSec };
}

// Speaker labels as the OpenWhispr CLI renders them ("Me", a name you assigned,
// "Speaker N"), except that a single unnamed remote speaker in a call with
// exactly one other attendee gets that attendee's name.
function renderTranscript(note, segs, start, otherPartyName) {
  if (!segs) {
    const text = String(note.transcript ?? "").trim();
    return { markdown: text, segments: [] };
  }
  const remote = segs.filter((s) => s.source !== "mic");
  const nameRemote = otherPartyName && new Set(remote.map((s) => s.speaker ?? "")).size <= 1 && !remote.some((s) => s.speakerName && !s.speakerIsPlaceholder);
  const label = (s) => {
    if (s.source === "mic") return cfg.selfLabel;
    if (s.speakerName && !s.speakerIsPlaceholder) return s.speakerName;
    if (nameRemote) return otherPartyName;
    if (s.speaker) {
      const n = Number.parseInt(String(s.speaker).replace("speaker_", ""), 10);
      return Number.isNaN(n) ? String(s.speaker) : `Speaker ${n + 1}`;
    }
    return "Speaker";
  };
  const atSec = (ts) => (typeof ts === "number" && Number.isFinite(ts) ? Math.max(0, Math.round(ts > 1e9 ? (ts - start.getTime()) / 1000 : ts)) : null);
  const clock = (sec) => [Math.floor(sec / 3600), Math.floor((sec % 3600) / 60), sec % 60].map((n) => String(n).padStart(2, "0")).join(":");

  const segments = segs
    .map((s) => ({ at: atSec(s.timestamp), speaker: label(s), source: s.source ?? null, text: String(s.text ?? "").trim() }))
    .filter((s) => s.text);
  const turns = [];
  for (const s of segments) {
    const last = turns.at(-1);
    if (last && last.speaker === s.speaker) last.text += " " + s.text;
    else turns.push({ ...s });
  }
  const markdown = turns.map((t) => `**${t.speaker}**${t.at !== null ? ` (${clock(t.at)})` : ""}: ${t.text}`).join("\n\n");
  return { markdown, segments };
}

// ───────────────────────── macOS call log (through the call-lookup helper app) ─────────────────────────

// macOS protects the call history with Full Disk Access. That goes to a tiny helper
// (call-lookup/), not to node. `open` starts it as its own app, so macOS checks the
// helper's permission and not that of whatever started this script.
async function callLookup(...args) {
  if (!(await stat(CALL_APP).catch(() => null))) throw new Error("call lookup helper not installed, run ./install.sh");
  const dir = await mkdtemp(join(tmpdir(), "openwhispr-call-")); // readable only by you, removed below
  const out = join(dir, "out.json");
  try {
    await exec("/usr/bin/open", ["-g", "-n", "--stdout", out, CALL_APP, "--args", ...args.map(String)], { timeout: 10_000 });
    for (const until = Date.now() + 10_000; Date.now() < until; await sleep(50)) {
      const text = await readFile(out, "utf8").catch(() => "");
      if (!text.endsWith("\n")) continue;
      const result = JSON.parse(text);
      if (result.error) throw new Error(result.error);
      return result;
    }
    throw new Error("call lookup helper did not answer");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function findCall(timing) {
  const slack = 3 * 60_000;
  const s = timing.start.getTime();
  const e = Math.max(timing.end.getTime(), s + 60_000);
  const from = (s - slack) / 1000 - CORE_DATA_EPOCH - 6 * 3600;
  const to = (e + slack) / 1000 - CORE_DATA_EPOCH;
  let best = null;
  for (const r of await callLookup(from.toFixed(0), to.toFixed(0))) {
    const cs = (r.ZDATE + CORE_DATA_EPOCH) * 1000;
    const ce = cs + r.ZDURATION * 1000;
    const overlap = Math.min(e + slack, ce) - Math.max(s - slack, cs);
    if (overlap <= 0) continue;
    const score = overlap / 1000 - Math.abs(cs - s) / 1000;
    if (!best || score > best.score) best = { r, cs, score };
  }
  if (!best) return null;
  const { r, cs } = best;
  const address = String(r._address ?? "").trim();
  const isEmail = address.includes("@");
  return {
    number: isEmail ? null : toE164(address, CALLING_CODES[String(r.ZISO_COUNTRY_CODE ?? "").toLowerCase()] ?? cfg.defaultCallingCode),
    email: isEmail ? address.toLowerCase() : null,
    address,
    direction: r.ZORIGINATED === 1 ? "outgoing" : r.ZORIGINATED === 0 ? "incoming" : null,
    startedAt: new Date(cs).toISOString(),
    durationSec: Math.round(r.ZDURATION),
  };
}

// What to change on the note of a phone call: { title?, folder_id? }. Only OpenWhispr's
// default names are replaced, and a note only moves out of the standard Meetings folder
// (or none) into "Phone Calls", if you have a folder with that name.
const DEFAULT_TITLES = new Set(["", "new note", "untitled", "untitled note"]);
function callChanges(note, call, timing, folders) {
  if (!call) return {};
  // A call just before a video meeting, or a short one during it, doesn't make it a phone call.
  const start = timing.start.getTime(), end = Math.max(timing.end.getTime(), start + 1000), callStart = Date.parse(call.startedAt);
  if (Math.min(end, callStart + call.durationSec * 1000) - Math.max(start, callStart) < (end - start) / 2) return {};

  const changes = {};
  const who = call.number ?? call.email ?? call.address;
  if (who && call.direction && DEFAULT_TITLES.has(String(note.title ?? "").trim().toLowerCase())) changes.title = `Phone call ${call.direction === "outgoing" ? "to" : "from"} ${who}`;
  const current = folders.find((f) => String(f.id) === String(note.folder_id));
  const target = folders.find((f) => f.name?.trim().toLowerCase() === "phone calls" && !f.deleted_at && (note.space_id == null || f.space_id === note.space_id));
  if (target && (note.folder_id == null || (current?.is_default && current.name === "Meetings"))) changes.folder_id = target.id;
  return changes;
}

// ───────────────────────── OpenWhispr meeting audit log (optional trigger) ─────────────────────────

// OpenWhispr appends JSON lines (recording.started / recording.stopped, with the
// note id) when a managed AuditLogPath is set, falling back to its own audit folder
// if it can't write there. We read our own files from where we left off.
const auditDirs = () => [...new Set([cfg.auditDir, join(OW_DATA, "audit")].filter(Boolean))];

async function readAudit(state) {
  const events = [];
  const seen = new Set();
  for (const dir of auditDirs()) {
    let names;
    try { names = await readdir(dir); } catch { continue; }
    for (const name of names.filter((n) => /^meeting-audit-.+-\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).sort()) {
      const file = join(dir, name);
      const st = await stat(file).catch(() => null);
      if (!st?.isFile() || (process.getuid && st.uid !== process.getuid())) continue;
      seen.add(file);
      const from = state.audit[file] ?? 0;
      if (st.size <= from) continue;
      const fh = await open(file, "r");
      const buf = Buffer.alloc(st.size - from);
      try { await fh.read(buf, 0, buf.length, from); } finally { await fh.close(); }
      const end = buf.lastIndexOf(0x0a);
      if (end < 0) continue; // partial line; read it next time
      state.audit[file] = from + end + 1;
      for (const line of buf.subarray(0, end).toString("utf8").split("\n")) {
        const ev = parseJson(line);
        if (/^recording\.(started|stopped)$/.test(ev?.event) && Number.isSafeInteger(ev.noteId)) events.push({ event: ev.event, noteId: ev.noteId, at: ev.ts, reason: ev.reason ?? null });
      }
    }
  }
  for (const file of Object.keys(state.audit)) if (!seen.has(file)) delete state.audit[file]; // rotated away
  return events;
}

async function auditChangedAt() {
  let latest = 0;
  for (const dir of auditDirs()) {
    const names = await readdir(dir).catch(() => []);
    for (const n of names) latest = Math.max(latest, (await stat(join(dir, n)).catch(() => null))?.mtimeMs ?? 0);
  }
  return latest;
}

// True while OpenWhispr's speaker-detection helper is running.
async function speakerDetectionBusy() {
  const pid = Number.parseInt(await readFile(join(OW_DATA, "sidecar-pids", "diarization.pid"), "utf8").catch(() => ""), 10);
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

// ───────────────────────── webhook ─────────────────────────

// WEBHOOK_HEADERS: extra request headers as a JSON object, e.g. a secret in your own header.
function extraHeaders() {
  if (!cfg.webhookHeaders) return {};
  let h = null;
  try { h = JSON.parse(cfg.webhookHeaders); } catch {}
  if (!h || typeof h !== "object" || Array.isArray(h) || Object.values(h).some((v) => typeof v !== "string")) {
    throw new Error(`WEBHOOK_HEADERS in .env must be a JSON object of text values, in single quotes: WEBHOOK_HEADERS='{"x-my-secret": "..."}'`);
  }
  return h;
}

async function post(payload) {
  const headers = { "Content-Type": "application/json", "User-Agent": `openwhispr-webhook/${VERSION}` };
  Object.assign(headers, extraHeaders());
  if (cfg.webhookSecret) headers.Authorization = `Bearer ${cfg.webhookSecret}`;
  if (payload.deliveryId) headers["X-OpenWhispr-Delivery"] = payload.deliveryId;
  const res = await fetch(cfg.webhookUrl, { method: "POST", headers, body: JSON.stringify(payload), redirect: "manual", signal: AbortSignal.timeout(60_000) });
  if (res.status >= 200 && res.status < 300) return res.status;
  const where = res.status >= 300 && res.status < 400 ? ` (redirected to ${res.headers.get("location")})` : "";
  const text = await res.text().catch(() => "");
  throw Object.assign(new Error(`webhook answered HTTP ${res.status}${where}: ${text.slice(0, 200)}`), { status: res.status });
}

function buildPayload(key, note, segs, timing, folders, call, stop) {
  const participants = participantsOf(note.participants);
  const others = participants.filter((p) => !p.self);
  const otherName = others.length === 1 ? others[0].name || others[0].email : null;
  const transcript = renderTranscript(note, segs, timing.start, otherName);
  const folder = folders.find((f) => String(f.id) === String(note.folder_id));
  return {
    event: "note.finished",
    deliveryId: uuidv5(`openwhispr-note:${key}`), // stable per note: use it to de-duplicate
    sentAt: new Date().toISOString(),
    recordedBy: cfg.recordedBy || null,
    source: { app: "openwhispr", tool: "openwhispr-webhook", version: VERSION },
    note: {
      id: note.id,
      clientNoteId: note.client_note_id ?? null,
      title: note.title ?? null,
      type: note.note_type,
      folder: folder ? { id: folder.id, name: folder.name } : null,
      startedAt: timing.start.toISOString(),
      endedAt: timing.end.toISOString(),
      durationSec: Math.round(timing.durSec),
      createdAt: parseUtc(note.created_at)?.toISOString() ?? null,
      updatedAt: parseUtc(note.updated_at)?.toISOString() ?? null,
      calendarEventId: note.calendar_event_id ?? null,
      participants,
      notes: note.content || null, // what you typed in the note
      summary: note.enhanced_content || null, // OpenWhispr's AI summary, if generated
      transcript,
    },
    call, // the phone/FaceTime call during the recording, from the macOS call log
    recording: stop ? { stoppedAt: stop.at, stopReason: stop.reason } : null,
  };
}

// ───────────────────────── main ─────────────────────────

async function check() {
  const line = (ok, text) => console.log(`${ok === null ? "--  " : ok ? "OK  " : "FAIL"} ${text}`);
  const reachable = await owReachable();
  line(reachable, "OpenWhispr desktop app reachable through its CLI bridge");
  if (reachable) {
    const notes = await ow(["--local", "notes", "list", "--limit", "200", "--format", "json"]);
    const types = notes.reduce((a, n) => ((a[n.note_type ?? "?"] = (a[n.note_type ?? "?"] ?? 0) + 1), a), {});
    console.log(`     ${notes.length} notes ${JSON.stringify(types)}; sending types: ${cfg.noteTypes.join(", ")}`);
  }
  const since = cfg.notBefore || (await readFile(STATE_PATH, "utf8").then((s) => JSON.parse(s).since).catch(() => null));
  line(null, since ? `Sends notes created after ${since}; older ones only with --send <id>` : "Sends notes created after the first run; older ones only with --send <id>");
  if (!cfg.webhookUrl) line(false, "WEBHOOK_URL is not set in .env");
  else {
    let names = [];
    try { names = [...Object.keys(extraHeaders()), ...(cfg.webhookSecret ? ["Authorization"] : [])]; } catch {}
    const sent = names.length ? `; sent ${names.join(", ")}` : "; no auth headers";
    try { line(true, `Webhook accepted a ping (HTTP ${await post({ event: "ping", sentAt: new Date().toISOString(), source: { tool: "openwhispr-webhook", version: VERSION } })}${sent})`); }
    catch (e) { line(false, `Webhook: ${e.message}`); }
  }
  if (cfg.callLog) {
    try {
      line(true, `macOS call log readable (${(await callLookup()).calls} calls)`);
    } catch (e) {
      line(false, `macOS call log: ${e.message}. Switch on "OpenWhispr Call Lookup" under Full Disk Access (or set CALL_LOG=off)`);
    }
  } else line(null, "Call log lookup off (CALL_LOG=off)");
  let profilePath = null;
  try { profilePath = (await exec("/usr/bin/plutil", ["-extract", "AuditLogPath", "raw", MANAGED_PREFS])).stdout.trim(); } catch {}
  const plist = await readFile(join(homedir(), "Library/LaunchAgents/local.openwhispr-webhook.plist"), "utf8").catch(() => "");
  const watching = plist.includes("<key>WatchPaths</key>");
  if (!profilePath) line(null, `Meeting events off: profile not installed, so notes are sent after SETTLE_MINUTES of quiet${watching ? "; run ./install.sh again to switch to a timer" : ""}`);
  else {
    line(profilePath === cfg.auditDir, `Meeting events on: OpenWhispr writes to ${profilePath}${profilePath === cfg.auditDir ? "" : ` but AUDIT_DIR is ${cfg.auditDir}`}`);
    line(watching, watching ? "Starts when a recording starts or stops; sends once OpenWhispr has finished the note" : "Still on the timer: run ./install.sh again to start on recording events");
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const keyOf = (n) => n.client_note_id || `local:${n.id}`;

// Ready to send a note whose recording stopped: OpenWhispr saved it after the stop
// and has been quiet since (no save, no speaker detection) for QUIET_AFTER_STOP_MS.
function stoppedReady(note, stop, now, lastBusyAt) {
  const stopAt = Date.parse(stop.at) || 0;
  if (now - stopAt >= MAX_AFTER_STOP_MS) return true;
  const updated = parseUtc(note.updated_at)?.getTime() ?? 0;
  const savedAfterStop = updated >= stopAt - 1000 || now - stopAt >= FINAL_SAVE_WAIT_MS;
  return savedAfterStop && now - updated >= QUIET_AFTER_STOP_MS && now - lastBusyAt >= QUIET_AFTER_STOP_MS;
}

// One look at OpenWhispr; sends what's finished. Returns whether a stopped
// recording is still being finished (so the run should look again), or null if
// OpenWhispr isn't reachable. The first pass looks at all notes, later ones only
// at stopped recordings, which is what the run waits for.
async function pass({ tries, lastBusyAt, full }) {
  const state = await loadState(); // re-read: a manual --send may have run meanwhile
  const now = Date.now();
  for (const ev of await readAudit(state)) {
    if (ev.event === "recording.started") { state.recording[ev.noteId] = { at: ev.at }; delete state.stopped[ev.noteId]; }
    else { delete state.recording[ev.noteId]; state.stopped[ev.noteId] = ev; }
  }
  for (const bag of [state.stopped, state.recording]) {
    for (const [id, v] of Object.entries(bag)) if (now - (Date.parse(v?.at) || 0) > 86_400_000) delete bag[id];
  }
  try {
    if (!(await owReachable())) { if (DRY_RUN || SEND_ID || full) log("OpenWhispr desktop app not reachable"); return null; }

    const cutoff = (cfg.notBefore && Date.parse(cfg.notBefore)) || Date.parse(state.since);
    const wanted = (n) => !n.deleted_at && !state.sent[keyOf(n)] && (!n.note_type || cfg.noteTypes.includes(n.note_type)) && (parseUtc(n.created_at)?.getTime() ?? 0) >= cutoff;
    let notes;
    if (full || SEND_ID) {
      notes = await ow(["--local", "notes", "list", "--limit", "200", "--format", "json"]);
      if (SEND_ID) notes = notes.filter((n) => String(n.id) === String(SEND_ID));
      if (SEND_ID && !notes.length) log(`No note with id ${SEND_ID}`);
    } else {
      notes = (await Promise.all(Object.keys(state.stopped).map((id) => owFullNote(id).catch(() => null)))).filter(Boolean);
    }

    let waiting = false;
    const due = [];
    for (const n of notes) {
      if (SEND_ID) { due.push(n); continue; }
      const stop = state.stopped[n.id];
      if (!wanted(n)) { if (stop) delete state.stopped[n.id]; continue; }
      const tried = tries.get(n.id);
      if (tried && (tried.count >= MAX_TRIES || now < tried.nextAt)) { if (tried.count < MAX_TRIES) waiting = true; continue; }
      if (stop) {
        if (stoppedReady(n, stop, now, lastBusyAt)) due.push(n);
        else waiting = true;
      } else if (!state.recording[n.id] && now - (parseUtc(n.updated_at)?.getTime() ?? now) >= cfg.settleMinutes * 60_000) {
        due.push(n); // no recording event (audit log off, or an upload): sent once it has been quiet
      }
    }

    let folders = null;
    let callLogOk = cfg.callLog;
    for (const item of due) {
      const key = keyOf(item);
      try {
        const note = { ...item, ...(await owFullNote(item.id)) };
        if (!SEND_ID && !cfg.noteTypes.includes(note.note_type)) continue;
        const segs = segmentsOf(note);
        const hasText = segs ? segs.some((s) => String(s.text ?? "").trim()) : String(note.transcript ?? "").trim();
        if (!hasText && !SEND_ID) { delete state.stopped[note.id]; continue; } // nothing said
        folders ??= await ow(["--local", "folders", "list", "--format", "json"]).catch(() => []);
        const timing = noteTiming(note, segs);
        let call = null;
        if (callLogOk) {
          try { call = await findCall(timing); }
          catch (e) { callLogOk = false; warn(`Sending without call info: ${(e.stderr || e.message).trim().split("\n")[0]} (see "Phone calls" in the README)`); }
        }
        const changes = callChanges(note, call, timing, folders);
        Object.assign(note, changes); // also what the webhook gets, even if the update below fails
        const update = [...(changes.title ? ["--title", changes.title] : []), ...(changes.folder_id ? ["--folder", String(changes.folder_id)] : [])];
        if (update.length && !DRY_RUN) await ow(["--local", "notes", "update", String(note.id), ...update]).catch((e) => warn(`Note #${note.id} not renamed or moved in OpenWhispr: ${e.message}`));
        const payload = buildPayload(key, note, segs, timing, folders, call, state.stopped[note.id]);
        const summary = `#${note.id} ${note.note_type} ${payload.note.startedAt} (${Math.round(timing.durSec / 60)} min, ${payload.note.participants.length} participants${call ? ", phone call" : ""}, ${payload.note.transcript.segments.length} segments)`;
        if (DRY_RUN) { log(`[dry-run] would send ${summary}${changes.title ? `, renamed to "${changes.title}"` : ""}${changes.folder_id ? ", moved to Phone Calls" : ""}`); continue; }
        const status = await post(payload);
        state.sent[key] = { noteId: note.id, deliveryId: payload.deliveryId, sentAt: payload.sentAt };
        delete state.stopped[note.id];
        tries.delete(item.id);
        await saveState(state);
        log(`Sent ${summary} → HTTP ${status}`);
      } catch (e) {
        process.exitCode = 1;
        const t = { count: (tries.get(item.id)?.count ?? 0) + 1, nextAt: Date.now() + RETRY_MS };
        tries.set(item.id, t);
        if (t.count < MAX_TRIES) waiting = true;
        warn(`Note #${item.id} not sent, will retry ${t.count < MAX_TRIES ? "in a minute" : "on the next recording or check"}: ${e.message}`);
      }
    }
    return waiting;
  } finally {
    await saveState(state);
  }
}

// launchd starts this when OpenWhispr's audit log changes (a recording started or
// stopped), or on a timer without it. Send what's finished; while a stopped
// recording is still being finished, look again every few seconds; then quit.
async function main() {
  if (CHECK) return check();
  if (CHECK_CALLS) {
    if (!cfg.callLog) return console.log("off");
    return callLookup().then((r) => console.log(`ok ${r.calls}`), (e) => { console.log(e.message); process.exitCode = 1; });
  }
  if (!cfg.webhookUrl && !DRY_RUN) { warn("WEBHOOK_URL is not set in .env; nothing to do"); process.exitCode = 1; return; }
  if (cfg.notBefore && Number.isNaN(Date.parse(cfg.notBefore))) warn(`NOT_BEFORE=${cfg.notBefore} is not a date; ignoring it`);

  const tries = new Map(); // note id → failed deliveries in this run
  const startedAt = Date.now();
  let lastBusyAt = 0;
  for (let full = true; ; full = false) {
    const passAt = Date.now();
    if (await speakerDetectionBusy()) lastBusyAt = passAt;
    const waiting = await pass({ tries, lastBusyAt, full });
    if (waiting === null || SEND_ID || DRY_RUN) return;
    if (!waiting && (await auditChangedAt()) < passAt) return; // nothing new arrived while we looked
    if (Date.now() - startedAt > MAX_RUN_MS) return;
    await sleep(POLL_MS);
  }
}

main().catch((e) => { warn(e.stack || e.message); process.exitCode = 1; });
