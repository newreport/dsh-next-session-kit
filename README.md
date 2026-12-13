# dsh-next-session-kit

[English](README.md) · [中文](README.zh.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

A local session toolkit for the DeepSeek Harness (`dsh`) web GUI. It edits sent messages, edits assistant replies, removes turns from the model context, moves sessions between workspaces, and permanently deletes archived sessions. It only manages data on this machine.

## Features

All actions sit in a small row under each finished assistant reply, in the session's context menu, or on archived session rows.

| Action | Where | What happens |
|---|---|---|
| Edit a sent message | Under your own message | Starts a new timeline: the session is forked just before that message, the edited text is sent in the new session, and the original session is permanently deleted. |
| Delete turn | Reply row | The turn is removed from the model context. Later requests no longer include it. |
| Edit reply | Reply row | The model sees the edited text in place of the original reply. An "Edited" badge and an edit timeline appear under the message. |
| Move to workspace… | Session menu | The session is recreated in the target workspace with its history, and the original is permanently deleted. |
| Delete session | Session menu | The session's local log and projection cache are removed after a confirmation dialog. |
| Queue outgoing messages | Above the composer | Send while the assistant works: messages are held here and the head is sent automatically when the current turn ends. Each session sets its own length (1–50). |

The Edit action under your own message replaces DSH's built-in row for user messages while the plugin is loaded: the bubble is still rendered by DSH, and the row keeps Copy next to Edit. Anything another plugin adds above the user bubble is not shown while this plugin is active.

## Finding the delete entry

Right-click a session row (or open its `⋯` menu) and choose **Delete session…**. It sits below **Move to workspace…** (which is below DSH's own Archive item), and is available on every session, so you do not need to change the archived filter. A confirmation dialog follows; confirming removes the session's local log and projection cache. Deletion is permanent.

## What to know before using it

- **Editing a sent message creates a new session.** Its id changes. Everything before the edited message is copied. Messages with attachments cannot be edited yet.
- **Deleting a turn changes the model context only.** The turn stays visible in the transcript with a "Deleted" badge. In the model's view DSH replaces the turn with a short marker. A turn whose tool calls are still open cannot be deleted.
- **Editing a reply changes the model context only.** The transcript keeps the original text and shows the edited version below it, with the earlier versions in the timeline. Features that read the stored log directly, such as the title preview and statistics, still see the original text.
- **Moving a session creates a new session.** Its id changes. History is copied up to the last completed turn. The target must be a different workspace.
- **Running sessions are protected.** Every action that changes or deletes a session is refused while that session is running.
- **Deletion is permanent.** Back up `<DSH_HOME>/sessions` first if you need a copy.

## Prompt cache cost

The cache follows request content, not the session id. After an edit or a delete, the first request pays full price from the changed message onward. Requests after that are cached again. Deleting a turn sends less content from then on.

## Languages

English, Japanese, Chinese and Korean. DSH does not ship Korean, so this plugin adds it to the language list. Other DSH text stays in the fallback language (English) while Korean is selected.

## Install

```sh
dsh plugin --profile <your-profile> add github:newreport/dsh-next-session-kit
```

Restart DSH, or reload the page if the host half is already active.

## Development

```sh
node --test
node --check lib/client.js
```

The host logic is covered by `node:test` under `test/`. It has not been exercised end to end in a live GUI; see the CHANGELOG.

## Licence

MIT. See [LICENSE](LICENSE).
