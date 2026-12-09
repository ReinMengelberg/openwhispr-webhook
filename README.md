# OpenWhispr Webhook

Send finished [OpenWhispr](https://github.com/OpenWhispr/openwhispr) meeting notes to a webhook (n8n, Zapier, Make or your own endpoint) straight from your Mac. It runs locally, and nothing goes through OpenWhispr's cloud.

OpenWhispr records and transcribes meetings on your device, but it has no webhooks or automations to pass them on ([#3277](https://github.com/OpenWhispr/openwhispr/issues/3277)). This small companion fills that gap. It watches the desktop app through OpenWhispr's official CLI and POSTs each meeting once it's finished, with the transcript, the attendees and, if you want, the phone call it belonged to. What happens next (filing it in your CRM, Notion or a Slack channel) is up to your workflow.

*Community project, not affiliated with OpenWhispr.*

```
OpenWhispr desktop app ──(official CLI)──► openwhispr-webhook ──(POST JSON)──► your webhook
   └─ meeting audit log (optional) ─────────────▲    ▲─ macOS call log (optional)
```

## How it works

- launchd runs it every minute. A run does nothing unless a recording just stopped or the 5-minute check is due.
- A note is **finished** when either:
  - OpenWhispr reports that its recording stopped (needs the [optional profile](#optional-send-as-soon-as-a-recording-stops)) and the note has been quiet for a minute. That's typically 1–2 minutes after you hit stop.
  - Or it has been unchanged for `SETTLE_MINUTES` (default 10).
- Each note is sent once. Failed deliveries are retried every 5 minutes. Every delivery of the same note carries the same `deliveryId`, so receivers can de-duplicate on it.

## Requirements

- macOS, with the OpenWhispr desktop app running. Meeting events need OpenWhispr 1.12.1 or newer.
- Node.js 20.12 or newer (`brew install node`).

## Install

```sh
git clone https://github.com/ReinMengelberg/openwhispr-webhook.git
cd openwhispr-webhook
./install.sh                          # installs into ~/.openwhispr/webhook
open -e ~/.openwhispr/webhook/.env    # set WEBHOOK_URL (and WEBHOOK_SECRET)
./install.sh                          # starts the background job
node ~/.openwhispr/webhook/openwhispr-webhook.mjs --check
```

- **Update:** `git pull && ./install.sh`. Your `.env` and state are kept.
- **Uninstall:** `./install.sh --uninstall`, then delete `~/.openwhispr/webhook`.

## Settings (`~/.openwhispr/webhook/.env`)

| Key | Default | |
|---|---|---|
| `WEBHOOK_URL` | (none) | Where finished notes are POSTed |
| `WEBHOOK_SECRET` | (none) | Sent as `Authorization: Bearer <secret>` |
| `RECORDED_BY` | (none) | Your name or email, included as `recordedBy` |
| `NOTE_TYPES` | `meeting` | Also possible: `upload`, `personal` |
| `NOT_BEFORE` | install date | Older notes are never sent |
| `SETTLE_MINUTES` | `10` | Quiet time before a note counts as finished (without meeting events) |
| `SCAN_MINUTES` | `5` | How often OpenWhispr is checked when no event arrives |
| `SELF_LABEL` | `Me` | Label for your own microphone in the transcript |
| `CALL_LOG` | `on` | Add the phone/FaceTime call that overlaps a recording |
| `DEFAULT_CALLING_CODE` | `+31` | For call-log numbers without a country code |
| `AUDIT_DIR` | `/Users/Shared/openwhispr-audit` | Must match the profile |

## Payload

`POST` with `Content-Type: application/json`:

```json
{
  "event": "note.finished",
  "deliveryId": "8d3e1f2a-4b6c-5d7e-9f80-a1b2c3d4e5f6",
  "sentAt": "2026-12-09T13:12:02.114Z",
  "recordedBy": "jane@example.com",
  "source": { "app": "openwhispr", "tool": "openwhispr-webhook", "version": "1.0.0" },
  "note": {
    "id": 4,
    "clientNoteId": "…",
    "title": "Quarterly review",
    "type": "meeting",
    "folder": { "id": 5, "name": "Meetings" },
    "startedAt": "2026-12-09T11:59:09.000Z",
    "endedAt": "2026-12-09T12:53:19.211Z",
    "durationSec": 3250,
    "calendarEventId": "…",
    "participants": [
      { "email": "alex@customer.com", "name": "Alex", "self": false, "responseStatus": "accepted" },
      { "email": "jane@example.com", "name": null, "self": true, "responseStatus": "accepted" }
    ],
    "notes": null,
    "summary": null,
    "transcript": {
      "markdown": "**Me** (00:05:40): Shall we start?\n\n**Alex** (00:05:44): …",
      "segments": [{ "at": 340, "speaker": "Me", "source": "mic", "text": "Shall we start?" }]
    }
  },
  "call": { "number": "+31612345678", "email": null, "address": "06-12345678", "direction": "outgoing", "startedAt": "…", "durationSec": 1200 },
  "recording": { "stoppedAt": "2026-12-09T12:53:30.000Z", "stopReason": "user" }
}
```

- `notes` is what you typed in the note, and `summary` is OpenWhispr's AI summary, if generated. Both are `null` when empty.
- `call` and `recording` are `null` when not available.
- `--check` sends `{"event":"ping"}`. Answer it with any 2xx response and otherwise ignore it.
- Any 2xx response counts as delivered.

## Optional: send as soon as a recording stops

OpenWhispr 1.12.1+ can keep a **meeting audit log**: one line when a recording starts or stops, with the note id and no content. It's an IT feature, switched on by a managed setting, `AuditLogPath`. [`profile/openwhispr-meeting-events.mobileconfig`](profile/openwhispr-meeting-events.mobileconfig) sets only that setting, pointing at `/Users/Shared/openwhispr-audit`.

1. Double-click the file, then open **System Settings → General → Device Management**, select it and choose **Install** (admin password).
2. Restart OpenWhispr, then run `--check`. It should say *Meeting events on*.

**Side effects:** OpenWhispr treats the Mac as managed but keeps its default policy, so nothing is locked or turned off. To undo, remove the profile in the same settings pane.

**Organisations with device management:** deploy the same key (`AuditLogPath` in the `com.gizmolabs.openwhispr` domain) to everyone.

*Experimental:* this uses OpenWhispr behaviour that isn't in its docs yet. Without the profile, everything still works; it just waits `SETTLE_MINUTES`.

## Optional: phone calls

When a phone or FaceTime call overlaps a recording, it's added as `call`, so a receiver can match the number to a contact.

- **Needs Full Disk Access** for the node binary, because macOS protects the call log. `install.sh` prints the exact path to add under **System Settings → Privacy & Security → Full Disk Access**.
- **Without it:** `call` is `null`. To skip the lookup entirely, set `CALL_LOG=off`.

## Receiving it in n8n

1. Add a **Webhook** node: method `POST`, Authentication **Header Auth** (name `Authorization`, value `Bearer <your secret>`), Respond **Immediately**.
2. Put its production URL in `WEBHOOK_URL` and the secret in `WEBHOOK_SECRET`.
3. Continue only when `event` is `note.finished`, and de-duplicate on `deliveryId` if your target can't (for example, use it as the record id).

## Commands

```sh
node ~/.openwhispr/webhook/openwhispr-webhook.mjs --check      # OpenWhispr, webhook, call log, meeting events
node ~/.openwhispr/webhook/openwhispr-webhook.mjs --dry-run    # what would be sent now; sends nothing
node ~/.openwhispr/webhook/openwhispr-webhook.mjs --send 12    # (re)send note 12 now
tail -f ~/Library/Logs/openwhispr-webhook.log
```

## Privacy

- **What gets sent:** transcripts go only to the `WEBHOOK_URL` you set. Point it at something you trust, such as a self-hosted n8n.
- **What it reads:** OpenWhispr only through its official CLI (it never touches the app's database), and the call log read-only.
- **Your settings:** `.env` is readable only by you.

## License

MIT
