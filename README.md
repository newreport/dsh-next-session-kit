# dsh-next-session-kit

[English](README.md) · [中文](README.zh.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

Permanently delete an **archived** session from the DeepSeek Harness (`dsh`) web GUI.

DSH can archive a session, but it cannot remove one. This plugin adds a **Delete session** button to archived session rows. After a confirmation dialog, it removes that session's local log directory and its projection cache. The row then disappears immediately.

## What it does

- Shows a delete button on **archived rows only**, after the archive action.
- Asks for confirmation in a dialog that warns the deletion is permanent.
- Refuses to delete a session that is still running (HTTP 409). Stop it first.
- Deletes only that session's data:
  - `<DSH_HOME>/sessions/<project>/<session>/` (the session log)
  - `<DSH_HOME>/storages/session_projcache/sessions/<session>.json` (projection cache)
- Leaves shared data alone: attachments, the request-image cache, and the file-upload index.
- Is idempotent: deleting a session that no longer exists is reported as `not_found` and does not fail.

## Not included (v0.1.0)

These were requested but are **not implemented**, because the current DSH core does not provide the required mechanisms to a plugin:

- **Deleting one message or one turn inside a session.** The model context is derived from the append-only session log, and the transcript renders from that log. A plugin cannot remove an earlier turn from the log or hide it from the transcript.
- **Editing a sent message as a new branch in the same session.** The only available mechanism creates a new session through fork, not a branch inside the existing one.
- **Editing an assistant reply in place.** A projection can change what the model sees, but the transcript still renders the original text, so the edit would not be shown consistently.
- **Moving a session with its data to another workspace.** A session's storage path and workspace membership are derived from its working directory, and no API changes it.

These need changes in DSH core. They are tracked as future work, not promised in this release.

## Requirements

- DeepSeek Harness with the Cordis plugin host (`@deepseek-ai/cordis` ^4.0.1).
- Node.js `^22.19.0 || >=24.0.0`.

## Install

Install into a profile from GitHub:

```sh
dsh plugin --profile <your-profile> add github:newreport/dsh-next-session-kit
```

Then restart DSH. The delete button appears on archived session rows.

## Coexistence with dsh-session-delete

[`@mcf171/dsh-session-delete`](https://github.com/mcf171/dsh-session-delete) adds a delete action to every session row menu. This plugin adds the delete action to archived rows only. Both can be installed. Use one of them if you prefer a single entry point.

## Safety

Deletion is permanent. Once deleted, a session cannot be restored by this plugin. Back up `<DSH_HOME>/sessions` first if you need a copy.

## Development

```sh
node --test
node --check lib/purge.js
node --check lib/index.js
node --check lib/client.js
```

The purge logic is pure and is covered by `test/purge.test.mjs`. The browser half has not been exercised against a live GUI in this release; see the CHANGELOG.

## Licence

MIT. See [LICENSE](LICENSE).
