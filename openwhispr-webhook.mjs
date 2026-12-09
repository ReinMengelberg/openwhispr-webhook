#!/usr/bin/env node
// OpenWhispr Webhook: POST finished OpenWhispr meeting notes to a webhook URL
// (n8n, Zapier, Make, your own endpoint). Runs every minute from launchd; see
// install.sh. Settings live in the .env next to this file.
//
//   node openwhispr-webhook.mjs              normal run
//   node openwhispr-webhook.mjs --check      self-test: OpenWhispr, webhook, call log, meeting events
//   node openwhispr-webhook.mjs --dry-run    show what would be sent; send nothing
//   node openwhispr-webhook.mjs --send <id>  send one note now, even if it was sent before
//
// A note counts as finished when OpenWhispr's meeting audit log reports that its
// recording stopped (optional, see profile/) and the note has been quiet for a
// minute, or otherwise when it has been unchanged for SETTLE_MINUTES.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, writeFile, rename, readdir, stat, open } from "node:fs/promises";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = "1.0.0";
const exec = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const OW_CLI = join(HERE, "node_modules/@openwhispr/cli/dist/index.js");
const STATE_PATH = process.env.OPENWHISPR_WEBHOOK_STATE || join(HERE, "state.json");
const CALL_DB = join(homedir(), "Library/Application Support/CallHistoryDB/CallHistory.storedata");
const MANAGED_PREFS = "/Library/Managed Preferences/com.gizmolabs.openwhispr.plist";
const UUID_NAMESPACE = "6f1c2b0e-5a7d-4c3e-9b8a-0d4e2f1a7c55";
const CORE_DATA_EPOCH = 978307200; // 2001-01-01T00:00:00Z in unix seconds
const AFTER_STOP_QUIET_MS = 60_000; // OpenWhispr finishes speaker labels shortly after a stop

try { process.loadEnvFile(process.env.OPENWHISPR_WEBHOOK_ENV || join(HERE, ".env")); }
catch (e) { if (e.code !== "ENOENT") throw e; }

const env = (key, fallback = "") => (process.env[key] ?? "").trim() || fallback;
const cfg = {
  webhookUrl: env("WEBHOOK_URL"),
  webhookSecret: env("WEBHOOK_SECRET"),
  noteTypes: env("NOTE_TYPES", "meeting").split(",").map((s) => s.trim()).filter(Boolean),
  settleMinutes: Number(env("SETTLE_MINUTES", "10")),
  scanMinutes: Number(env("SCAN_MINUTES", "5")),
  notBefore: env("NOT_BEFORE"),
  selfLabel: env("SELF_LABEL", "Me"),
  recordedBy: env("RECORDED_BY"),
  defaultCallingCode: env("DEFAULT_CALLING_CODE", "+31"),
  callLog: env("CALL_LOG", "on") !== "off",
  auditDir: env("AUDIT_DIR", "/Users/Shared/openwhispr-audit"),
};

const argv = process.argv.slice(2);
const CHECK = argv.includes("--check");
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
    return { sent: {}, stopped: {}, audit: {}, lastScanAt: 0, ...s };
  } catch (e) {
    if (e.code === "ENOENT") return { sent: {}, stopped: {}, audit: {}, lastScanAt: 0 };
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

// ───────────────────────── macOS call log (needs Full Disk Access) ─────────────────────────

async function findCall(timing) {
  const slack = 3 * 60_000;
  const s = timing.start.getTime();
  const e = Math.max(timing.end.getTime(), s + 60_000);
  const from = (s - slack) / 1000 - CORE_DATA_EPOCH - 6 * 3600;
  const to = (e + slack) / 1000 - CORE_DATA_EPOCH;
  const sql = `SELECT *, CAST(ZADDRESS AS TEXT) AS _address FROM ZCALLRECORD WHERE ZDATE BETWEEN ${from.toFixed(0)} AND ${to.toFixed(0)} AND ZDURATION > 0`;
  const { stdout } = await exec("/usr/bin/sqlite3", ["-readonly", "-json", `file:${CALL_DB}?mode=ro`, sql], { maxBuffer: 16 * 1024 * 1024 });
  let best = null;
  for (const r of parseJson(stdout.trim() || "[]") ?? []) {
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

// ───────────────────────── OpenWhispr meeting audit log (optional trigger) ─────────────────────────

// OpenWhispr appends JSON lines (recording.started / recording.stopped, with the
// note id) when a managed AuditLogPath is set. We read our own files from where
// we left off.
async function readAuditStops(state) {
  if (!cfg.auditDir) return [];
  let names;
  try { names = await readdir(cfg.auditDir); } catch { return []; }
  const stops = [];
  const seen = new Set();
  for (const name of names.filter((n) => /^meeting-audit-.+-\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).sort()) {
    const file = join(cfg.auditDir, name);
    const st = await stat(file).catch(() => null);
    if (!st?.isFile() || (process.getuid && st.uid !== process.getuid())) continue;
    seen.add(name);
    const from = state.audit[name] ?? 0;
    if (st.size <= from) continue;
    const fh = await open(file, "r");
    const buf = Buffer.alloc(st.size - from);
    try { await fh.read(buf, 0, buf.length, from); } finally { await fh.close(); }
    const end = buf.lastIndexOf(0x0a);
    if (end < 0) continue; // partial line; read it next time
    state.audit[name] = from + end + 1;
    for (const line of buf.subarray(0, end).toString("utf8").split("\n")) {
      const ev = parseJson(line);
      if (ev?.event === "recording.stopped" && Number.isSafeInteger(ev.noteId)) stops.push({ noteId: ev.noteId, at: ev.ts, reason: ev.reason ?? null });
    }
  }
  for (const name of Object.keys(state.audit)) if (!seen.has(name)) delete state.audit[name]; // rotated away
  return stops;
}

// ───────────────────────── webhook ─────────────────────────

async function post(payload) {
  const headers = { "Content-Type": "application/json", "User-Agent": `openwhispr-webhook/${VERSION}` };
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
  if (!cfg.webhookUrl) line(false, "WEBHOOK_URL is not set in .env");
  else {
    try { line(true, `Webhook accepted a ping (HTTP ${await post({ event: "ping", sentAt: new Date().toISOString(), source: { tool: "openwhispr-webhook", version: VERSION } })})`); }
    catch (e) { line(false, `Webhook: ${e.message}`); }
  }
  if (cfg.callLog) {
    try {
      const n = (await exec("/usr/bin/sqlite3", ["-readonly", `file:${CALL_DB}?mode=ro`, "SELECT count(*) FROM ZCALLRECORD"])).stdout.trim();
      line(true, `macOS call log readable (${n} calls)`);
    } catch {
      line(false, `macOS call log not readable: give Full Disk Access to ${process.execPath} (or set CALL_LOG=off)`);
    }
  } else line(null, "Call log lookup off (CALL_LOG=off)");
  let profilePath = null;
  try { profilePath = (await exec("/usr/bin/plutil", ["-extract", "AuditLogPath", "raw", MANAGED_PREFS])).stdout.trim(); } catch {}
  if (!profilePath) line(null, "Meeting events off: profile not installed, so notes are sent after SETTLE_MINUTES of quiet");
  else line(profilePath === cfg.auditDir, `Meeting events on: OpenWhispr writes to ${profilePath}${profilePath === cfg.auditDir ? "" : ` but AUDIT_DIR is ${cfg.auditDir}`}`);
}

async function main() {
  if (CHECK) return check();
  if (!cfg.webhookUrl && !DRY_RUN) { warn("WEBHOOK_URL is not set in .env; nothing to do"); process.exitCode = 1; return; }

  const state = await loadState();
  const now = Date.now();
  const stops = await readAuditStops(state);
  for (const s of stops) state.stopped[s.noteId] = s;
  for (const [id, s] of Object.entries(state.stopped)) if (now - (Date.parse(s.at) || 0) > 86_400_000) delete state.stopped[id];

  // Talk to OpenWhispr only when something may be ready: a recording just
  // stopped, a stopped one is still settling, or the periodic scan is due.
  const scanDue = now - state.lastScanAt >= cfg.scanMinutes * 60_000;
  if (!SEND_ID && !DRY_RUN && !stops.length && !Object.keys(state.stopped).length && !scanDue) { await saveState(state); return; }
  if (!(await owReachable())) { if (DRY_RUN || SEND_ID) log("OpenWhispr desktop app not reachable"); await saveState(state); return; }
  state.lastScanAt = now;

  const keyOf = (n) => n.client_note_id || `local:${n.id}`;
  const notBefore = cfg.notBefore ? Date.parse(cfg.notBefore) : null;
  let notes = await ow(["--local", "notes", "list", "--limit", "200", "--format", "json"]);
  if (SEND_ID) notes = notes.filter((n) => String(n.id) === String(SEND_ID));
  const due = notes.filter((n) => {
    if (SEND_ID) return true;
    if (n.deleted_at || state.sent[keyOf(n)]) return false;
    if (n.note_type && !cfg.noteTypes.includes(n.note_type)) return false;
    if (notBefore && (parseUtc(n.created_at)?.getTime() ?? 0) < notBefore) return false;
    const quiet = now - (parseUtc(n.updated_at)?.getTime() ?? now);
    const stop = state.stopped[n.id];
    if (stop) return quiet >= AFTER_STOP_QUIET_MS && now - (Date.parse(stop.at) || 0) >= AFTER_STOP_QUIET_MS;
    return quiet >= cfg.settleMinutes * 60_000;
  });
  if (SEND_ID && !due.length) log(`No note with id ${SEND_ID}`);

  let folders = null;
  let callLogOk = cfg.callLog;
  let failures = 0;
  for (const item of due) {
    const key = keyOf(item);
    try {
      const note = { ...item, ...(await owFullNote(item.id)) };
      if (!SEND_ID && !cfg.noteTypes.includes(note.note_type)) continue;
      const segs = segmentsOf(note);
      const hasText = segs ? segs.some((s) => String(s.text ?? "").trim()) : String(note.transcript ?? "").trim();
      if (!hasText && !SEND_ID) continue; // no transcript (yet)
      folders ??= await ow(["--local", "folders", "list", "--format", "json"]).catch(() => []);
      const timing = noteTiming(note, segs);
      let call = null;
      if (callLogOk) {
        try { call = await findCall(timing); }
        catch (e) { callLogOk = false; warn(`Call log not readable, sending without call info (Full Disk Access for ${process.execPath}?): ${(e.stderr || e.message).trim().split("\n")[0]}`); }
      }
      const payload = buildPayload(key, note, segs, timing, folders, call, state.stopped[note.id]);
      const summary = `#${note.id} ${note.note_type} ${payload.note.startedAt} (${Math.round(timing.durSec / 60)} min, ${payload.note.participants.length} participants${call ? ", phone call" : ""}, ${payload.note.transcript.segments.length} segments)`;
      if (DRY_RUN) { log(`[dry-run] would send ${summary}`); continue; }
      const status = await post(payload);
      state.sent[key] = { noteId: note.id, deliveryId: payload.deliveryId, sentAt: payload.sentAt };
      delete state.stopped[note.id];
      await saveState(state);
      log(`Sent ${summary} → HTTP ${status}`);
    } catch (e) {
      failures++;
      delete state.stopped[item.id]; // retry with the periodic scan, not every minute
      warn(`Note #${item.id} not sent, will retry: ${e.message}`);
    }
  }
  await saveState(state);
  if (failures) process.exitCode = 1;
}

main().catch((e) => { warn(e.stack || e.message); process.exitCode = 1; });
