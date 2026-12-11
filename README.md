# OpenWhispr Webhook

Send finished [OpenWhispr](https://github.com/OpenWhispr/openwhispr) meeting notes to a webhook (n8n, Zapier, Make or your own endpoint) straight from your Mac. It runs locally, and nothing goes through OpenWhispr's cloud.

OpenWhispr records and transcribes meetings on your device, but it has no webhooks or automations to pass them on ([#3277](https://github.com/OpenWhispr/openwhispr/issues/3277)). This small companion fills that gap. It watches the desktop app through OpenWhispr's official CLI and POSTs each meeting once it's finished, with the transcript, the attendees and, if you want, the phone call it belonged to. What happens next (filing it in your CRM, Notion or a Slack channel) is up to your workflow.

*Community project, not affiliated with OpenWhispr.*

```
OpenWhispr desktop app ──(official CLI)──► openwhispr-webhook ──(POST JSON)──► your webhook
   └─ meeting audit log (optional) ─────────────▲    ▲─ macOS call log (optional)
```

## Install

Takes about 5 minutes. Works the same for you and your colleagues.

**You need**

- A Mac with the [OpenWhispr](https://github.com/OpenWhispr/openwhispr) desktop app, 1.12.1 or newer, opened at least once.
- Node.js 20.12 or newer. With [Homebrew](https://brew.sh): `brew install node`.
- An administrator password for this Mac, for two steps in System Settings.
- The webhook URL and its secret, or a settings file from a colleague (see [Set up your team](#set-up-your-team)).

**Run this in Terminal**

```sh
git clone https://github.com/ReinMengelberg/openwhispr-webhook.git ~/openwhispr-webhook
cd ~/openwhispr-webhook
./install.sh
```

Got a settings file? Use `./install.sh ~/Downloads/openwhispr-webhook-settings.env` as the last line instead.

**The installer walks you through the rest.** It opens each settings screen, waits until you're done and carries on by itself. Press Enter to skip a step; you can always run `./install.sh` again to finish it.

| Step | What you do |
|---|---|
| 1. Webhook | Enter the URL and secret (not needed with a settings file), and your name or work email |
| 2. Meeting events | In **Device Management**, double-click *OpenWhispr Webhook: meeting events*, click **Install** and enter your password. Then quit OpenWhispr (Cmd+Q) and open it again |
| 3. Phone calls | In **Full Disk Access**, switch on *OpenWhispr Call Lookup*. Not in the list? Drag it there from the Finder window that opens. Don't switch on `node`, it isn't needed |
| 4. Phone Calls folder | Say yes if you want phone calls filed in their own folder in OpenWhispr |

**Is it working?** The installer ends with a check. These lines should say `OK`:

```
OK   OpenWhispr desktop app reachable through its CLI bridge
OK   Webhook accepted a ping (HTTP 200; …)
OK   macOS call log readable (… calls)
OK   Meeting events on: OpenWhispr writes to /Users/Shared/openwhispr-audit
OK   Starts when a recording starts or stops; sends once OpenWhispr has finished the note
```

Then record a short test meeting. It should arrive within a minute after you stop. Meetings from before the installation are never sent.

### Good to know

- **On the phone? Hang up first, then stop the recording.** macOS probably only lists a call once it has ended, so a recording you stop earlier can arrive without the number.
- **Closing the lid** right after a meeting is fine. The note is sent when the Mac wakes up.
- **Long meetings** take a few minutes longer, because OpenWhispr works out who said what first.

### If something isn't right

| You see | Do this |
|---|---|
| `FAIL OpenWhispr desktop app reachable` | Open OpenWhispr and run the check again |
| `FAIL Webhook: … HTTP 403` or `401` | The secret or the header name is wrong. Correct it in `~/.openwhispr/webhook/.env` |
| `FAIL Webhook: … HTTP 404` | The n8n workflow isn't active, or you used its test URL |
| `FAIL Webhook: WEBHOOK_HEADERS …` | Curly quotes, usually from pasting through a chat app. Type the quotes again as `'` and `"` |
| `FAIL macOS call log: no Full Disk Access` | Run `./install.sh` again and do step 3 |
| `--   Meeting events off` | Run `./install.sh` again and do step 2. Until then, notes are sent 10 to 15 minutes after a meeting |
| Check is fine, but a meeting didn't arrive | Look in `~/Library/Logs/openwhispr-webhook.log` |

**Run the check again:** `node ~/.openwhispr/webhook/openwhispr-webhook.mjs --check`

**Update:** `cd ~/openwhispr-webhook && git pull && ./install.sh`. Your settings are kept, and it only asks for what's new.

**Uninstall:** `./install.sh --uninstall`. Then delete `~/.openwhispr/webhook` and remove the profile under **System Settings → General → Device Management**.

## Set up your team

Set it up on your own Mac first. Then make a settings file, so colleagues don't have to type the URL and secret:

```sh
grep -E '^WEBHOOK_(URL|SECRET|HEADERS)=.' ~/.openwhispr/webhook/.env > ~/Desktop/openwhispr-webhook-settings.env
```

- **It contains your webhook secret.** Share it through a password manager, not through chat or Git, and delete it from your Desktop afterwards.
- Everyone sends to the same webhook. Their name or email arrives as `recordedBy`, so you can tell whose meeting it is.
- **With device management (MDM)** you can push both System Settings steps: the `AuditLogPath` key in the `com.gizmolabs.openwhispr` domain, and Full Disk Access for the helper through a Privacy Preferences Policy Control profile.

## How it works

- **With the meeting-events profile** (step 2): macOS (launchd) starts it when OpenWhispr logs that a recording started or stopped. After a stop it waits until OpenWhispr has saved the final transcript and the speaker labels (no save and no speaker detection for 10 seconds), sends the note and quits. Between meetings nothing runs.
- **Without the profile:** launchd starts it every 5 minutes; it sends notes that have been unchanged for `SETTLE_MINUTES` (default 10) and quits.
- Only notes created after its first run are sent. Send an older one with `--send <id>`.
- Each note is sent once. A failed delivery is retried every minute (5 times), and again on the next recording or check. Every delivery of the same note carries the same `deliveryId`, so receivers can de-duplicate on it.

## Settings (`~/.openwhispr/webhook/.env`)

| Key | Default | |
|---|---|---|
| `WEBHOOK_URL` | (none) | Where finished notes are POSTed |
| `WEBHOOK_SECRET` | (none) | Sent as `Authorization: Bearer <secret>` |
| `WEBHOOK_HEADERS` | (none) | Extra headers as JSON in single quotes, e.g. `'{"x-my-secret": "…"}'` |
| `RECORDED_BY` | (none) | Your name or email, included as `recordedBy` |
| `NOTE_TYPES` | `meeting` | Also possible: `upload`, `personal` |
| `NOT_BEFORE` | first run | Set a date to also send notes created since then |
| `SETTLE_MINUTES` | `10` | Quiet time before a note counts as finished (without meeting events) |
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
  "source": { "app": "openwhispr", "tool": "openwhispr-webhook", "version": "1.1.0" },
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

## About the meeting-events profile

OpenWhispr 1.12.1+ can keep a **meeting audit log**: one line when a recording starts or stops, with the note id and no content. It's an IT feature, switched on by a managed setting, `AuditLogPath`. [`profile/openwhispr-meeting-events.mobileconfig`](profile/openwhispr-meeting-events.mobileconfig) sets only that setting, pointing at `/Users/Shared/openwhispr-audit`.

**Side effects:** OpenWhispr treats the Mac as managed but keeps its default policy, so nothing is locked or turned off.

*Experimental:* this uses OpenWhispr behaviour that isn't in its docs yet (the audit log, and the `sidecar-pids/diarization.pid` file it keeps while detecting speakers).

## About phone calls

When a phone or FaceTime call overlaps a recording, it's added as `call`, so a receiver can match the number to a contact.

- **The note gets a name.** If it still has OpenWhispr's default name, it's renamed to *Phone call to +31612345678* or *Phone call from +31612345678*, in OpenWhispr and in the payload. Other names are left alone.
- **The note gets filed.** If you have a folder called *Phone Calls*, the note moves there from the standard *Meetings* folder. Notes you filed somewhere else stay put.
- **What counts as a phone call:** the call has to cover at least half of the recording. Otherwise `call` is still sent, but the note isn't renamed or moved.
- **One switch to turn on.** macOS protects the call history with Full Disk Access and has no narrower permission for it. `install.sh` builds a small helper app, *OpenWhispr Call Lookup*, opens the right settings screen and waits for you to switch it on. A script can't do that last step.
- **Why a helper:** node itself doesn't need Full Disk Access. The helper ([`call-lookup/call-lookup.c`](call-lookup/call-lookup.c)) opens only the call history, read-only, and returns only the calls in a window of at most 48 hours. Keep in mind that other programs running under your account can start it too.
- **Building it** needs Apple's command line tools (`xcode-select --install`; Homebrew already installs them). macOS ties the permission to the exact build, so you only have to switch it on again if an update changes the helper.
- **Without it:** `call` is `null`. To skip the lookup entirely, set `CALL_LOG=off`.

## Receiving it in n8n

1. Add a **Webhook** node: method `POST`, Authentication **Header Auth** (name `Authorization`, value `Bearer <your secret>`), Respond **Immediately**.
2. Put its production URL in `WEBHOOK_URL` and the secret in `WEBHOOK_SECRET`. If your credential uses another header name, use `WEBHOOK_HEADERS='{"<header name>": "<secret>"}'` instead.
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
- **What it changes:** only the name and folder of a phone call's note, as described under [About phone calls](#about-phone-calls).
- **Your settings:** `.env` is readable only by you.

## License

MIT
