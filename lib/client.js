// dsh-next-session-kit — browser half (client bundle).
//
// The browser half owns every surface this kit contributes to the Web GUI. It
// never touches the session log itself: the Node half of this package owns the
// routes on DSH's shared `/api` channel (`api/dsh-next-session-kit/...`) and
// the client only calls them.
//
// Layout of this file (each `// ===== SECTION: ... =====` marker starts one
// self-contained block; a later author appends new sections and calls them from
// `apply`):
//   - core (shared)     — the `K` object every section builds on: the route
//                         client, the `/records` store, the transient notice,
//                         the dialog host and `Dialog`/`IconButton` components,
//                         the shared <style> sheet (`dnsk-` classes), the locale
//                         dictionaries and the label helper.
//   - session delete    — archived-row delete button + confirmation dialog
//                         (v0.1.0 feature, unchanged in behaviour).
//   - edit user message — per-turn "Edit" control that forks the session before
//                         the message, opens the child and resends the edited
//                         text, deleting the original only after the prompt was
//                         accepted. The control is built (not registered) here;
//                         the turn-actions row composes it.
//   - turn actions      — the ONE `conversation.chat.turnTail` entry: the turn's
//                         action row (edit user message, delete turn, edit
//                         reply), the "Deleted"/"Edited" records badges and the
//                         collapsed edit timeline.
//   - move session      — "Move to workspace…" structured context-menu item and
//                         its dialog (host route `/move` recreates the session in
//                         the target workspace and purges the original).
//
// Only `react` is required: every glyph is inlined artwork and every surface is
// hand-built from the shipped Modal/IconActions measurements with
// `--dsw-alias-*` / `--dsw-radius-*` theme tokens (importing
// `dsh-client-ui-primitives` would change this package's client activation, so
// it is deliberately not a dependency).
window.__ModuleLoader__.load({
	id: "dsh-next-session-kit",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		var React = require("react");

		// =====================================================================
		// ===== SECTION: core (shared) =====
		// =====================================================================
		//
		// `K` is the single shared surface every later section uses. Documented
		// members:
		//
		//   K.NS                 locale namespace of this package.
		//   K.ROUTE              host route prefix (same origin, same port).
		//   K.call(path, body?, {method}) -> Promise<{status, json}>
		//                        JSON fetch to ROUTE + path resolved against
		//                        document.baseURI, credentials
		//                        'same-origin'. It never throws on HTTP errors:
		//                        the caller reads status/json.ok.
		//   K.ok(result)         true when status is 2xx and json.ok === true.
		//   K.failureCode(result)/K.failureMessage(result)
		//                        host error code / message of one K.call result.
		//   K.records            Map<sessionId, {edits, editHistory,
		//                        deletedTurns}>. `K.records.load(sessionId)`
		//                        fetches GET /records (in-flight dedupe, errors
		//                        keep the previous value); `K.useRecords(id)` is
		//                        the React subscription.
		//   K.notice(text)       transient notice in the shell.overlay layer
		//                        (replaces alert); ~6s auto-dismiss.
		//   K.dialogs            one-slot dialog host: `K.dialogs.open({key,
		//                        component, props})`, `K.dialogs.close()`.
		//   K.Dialog             presentational modal: {title, hint, busy,
		//                        status, error, children, actions, onClose}.
		//                        Buttons are disabled while busy; Escape and the
		//                        mask only close when not busy.
		//   K.IconButton         shipped IconActions metric button (28px, gap
		//                        8px, label-tertiary, hover bg).
		//   K.PREFIX / K.cls     shared CSS class prefix `dnsk-` and joiner.
		//   K.glyphs             {trash, pencil} inline 16px artwork.
		//   K.label(t, key)      dictionary read with English fallback.
		//   K.t(t, key)          label(...) over this package's own dictionaries.
		//   K.format(text, vars) replace `{name}` placeholders.
		//   K.useSnapshot(src, read, deps)
		//                        subscribe a component to a bare
		//                        `{getSnapshot, subscribe}` source.
		//   K.useStore(store)    useSyncExternalStore over a core store.

		/** Locale namespace shared by every dictionary and slot seat here. */
		const NS = "dsh-next-session-kit";

		/** Same-origin route prefix owned by this package's host half. */
		/**
		 * Host route prefix, DOCUMENT-RELATIVE on purpose: no leading slash.
		 *
		 * These routes live on DSH's shared `/api` channel (`connection.fetch`
		 * registrations on the host half), which is the transport DSH's own client
		 * already uses in every deployment — desktop protocol handler, loopback
		 * web, and a reverse-proxy sub-path. Addressing them relative to
		 * `document.baseURI` is the convention the shipped session-log-export
		 * plugin documents (`SESSION_LOG_EXPORT_PATH.slice(1)` in its
		 * `src/routes.ts`), and it is what makes a sub-path mount work.
		 */
		const ROUTE = "api/dsh-next-session-kit";

		/** CSS class prefix shared by every surface this bundle renders. */
		const PREFIX = "dnsk-";

		// --- one <style> tag: shipped `Rows.module.css` `.iconButton` metrics for
		// row actions, `MessageIconActions.module.css` metrics for the turn row,
		// and the shipped Modal recipe for dialogs.
		const CSS_ID = NS + "/client.css";
		const CSS_TEXT = [
			// Row action (sidebar session row): 24px box, -4px margins, xs radius.
			".dnsk-action{flex:none;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;margin:-4px;padding:0;border:none;border-radius:var(--dsw-radius-xs);background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer}",
			".dnsk-action:focus-visible{outline-offset:-2px}",
			"@media (hover:hover){.dnsk-action:hover{color:var(--dsw-alias-state-error-primary)}}",
			// Turn-tail action row: shrunk metrics of MessageIconActions.
			".dnsk-turn{display:flex;align-items:center;gap:8px;height:28px;margin-left:-6px}",
			".dnsk-icon{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:6px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer}",
			".dnsk-icon:focus-visible{outline-offset:-2px}",
			".dnsk-icon svg{width:17px;height:17px}",
			".dnsk-icon:disabled{opacity:.4;cursor:default}",
			"@media (hover:hover){.dnsk-icon:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}}",
			// User row this bundle renders in place of the shipped one: the same
			// right-aligned column and icon-row metrics as `.userRow`/`.actions`.
			".dnsk-userRow{display:flex;flex-direction:column;align-items:flex-end;gap:6px}",
			".dnsk-userActions{display:flex;align-items:center;gap:8px;height:calc(28px + var(--dsh-content-font-delta,0px))}",
			".dnsk-userActions .dnsk-icon svg{width:calc(15px + var(--dsh-content-font-delta,0px));height:calc(15px + var(--dsh-content-font-delta,0px))}",
			// Outgoing queue strip above the composer: rows, the add row, and the
			// per-session length setting.
			".dnsk-queue{display:flex;flex-direction:column;gap:6px;padding:8px 10px;border:0.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1)}",
			".dnsk-queueHeader{display:flex;align-items:center;gap:8px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}",
			".dnsk-queueCount{color:var(--dsw-alias-label-tertiary)}",
			".dnsk-queueRows{display:flex;flex-direction:column;gap:4px}",
			".dnsk-queueRow{display:flex;align-items:center;gap:6px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary)}",
			".dnsk-queueText{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			".dnsk-queueRemove{flex:none;width:20px;height:20px;padding:0;border:none;border-radius:var(--dsw-radius-xs);background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer}",
			"@media (hover:hover){.dnsk-queueRemove:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}}",
			".dnsk-queueAdd{display:flex;gap:6px}",
			".dnsk-queueAdd .dnsk-field{flex:1;min-height:0;height:30px;padding:4px 8px;font-size:12px;line-height:18px;resize:none}",
			".dnsk-queueFooter{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}",
			".dnsk-queueLimit{width:64px;height:26px;padding:0 6px;border:0.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-button-elevated-fill);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px}",
			// The framework's row wrapper gates reveal: hidden on earlier rows until
			// hover/focus, always visible on the latest row and on hoverless devices.
			"@media (hover:hover){[data-chat-flow-kind='user']:has(~[data-chat-flow-kind='user']) .dnsk-userActions,[data-chat-flow-kind='user']:has(~[data-chat-flow-kind='steering']) .dnsk-userActions{opacity:0;transition:opacity 80ms ease}[data-chat-flow-kind='user']:has(~[data-chat-flow-kind='user']):hover .dnsk-userActions,[data-chat-flow-kind='user']:has(~[data-chat-flow-kind='user']):focus-within .dnsk-userActions,[data-chat-flow-kind='user']:has(~[data-chat-flow-kind='steering']):hover .dnsk-userActions,[data-chat-flow-kind='user']:has(~[data-chat-flow-kind='steering']):focus-within .dnsk-userActions{opacity:1}}",
			// Dialog surface: fixed viewport layer, mask token + blur, l2 card.
			".dnsk-overlay{position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;padding:24px;pointer-events:auto}",
			".dnsk-mask{position:absolute;inset:0;background:var(--dsw-alias-bg-mask-1);backdrop-filter:var(--dsw-mask-blur)}",
			".dnsk-card{position:relative;z-index:1;display:flex;flex-direction:column;gap:8px;box-sizing:border-box;width:min(460px,100%);max-height:calc(100vh - 48px);overflow:auto;padding:20px;border-radius:var(--dsw-radius-panel);background:var(--dsw-alias-bg-layer-2);box-shadow:var(--dsw-elevation-prominent)}",
			".dnsk-title{margin:0;font-size:16px;line-height:24px;font-weight:500;color:var(--dsw-alias-label-primary)}",
			".dnsk-body{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}",
			".dnsk-hint{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}",
			".dnsk-status{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}",
			".dnsk-error{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}",
			".dnsk-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:8px}",
			".dnsk-button{box-sizing:border-box;min-width:72px;height:34px;padding:0 14px;border:0.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;cursor:pointer}",
			".dnsk-button:disabled{opacity:.5;cursor:default}",
			"@media (hover:hover){.dnsk-button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}",
			".dnsk-primary{border-color:transparent;background:var(--dsw-alias-button-elevated-fill)}",
			".dnsk-danger{color:var(--dsw-alias-state-error-primary)}",
			"@media (hover:hover){.dnsk-danger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger)}}",
			// Text field.
			".dnsk-field{box-sizing:border-box;width:100%;min-height:112px;max-height:40vh;resize:vertical;padding:8px 10px;border:0.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-button-elevated-fill);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px}",
			".dnsk-field:focus-visible{outline:none;border-color:var(--dsw-alias-state-business-primary)}",
			// Transient notice.
			".dnsk-toast{position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:1100;max-width:min(520px,calc(100vw - 48px));padding:8px 14px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);box-shadow:var(--dsw-elevation-prominent);font-size:13px;line-height:20px;overflow-wrap:anywhere}",
			".dnsk-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}"
		].join("");

		if (typeof document !== "undefined"
			&& document.querySelector("style[data-plugin-css=" + JSON.stringify(CSS_ID) + "]") === null) {
			const tag = document.createElement("style");
			tag.dataset.plugin = NS;
			tag.dataset.pluginCss = CSS_ID;
			tag.textContent = CSS_TEXT;
			document.head.appendChild(tag);
		}

		/**
		 * Join class names under the shared prefix.
		 * @param names - unprefixed class names.
		 * @returns the class attribute value.
		 */
		function cls(...names) {
			return names.map(name => PREFIX + name).join(" ");
		}

		/**
		 * Read one client service, the way DSH's own client plugins do.
		 *
		 * `ctx.get(name)` is STRICT by default (cordis `src/reflect.ts`): it
		 * returns nothing unless the providing fiber is currently ACTIVE, and
		 * this host hot-reloads changed profile modules on a timer. Property
		 * access walks the fiber chain and yields the current implementation.
		 * @param ctx - client plugin context.
		 * @param name - service name.
		 * @returns the service, or undefined.
		 */
		function serviceOf(ctx, name) {
			try {
				const current = Reflect.get(ctx, name);
				if (current !== undefined && current !== null) return current;
			} catch {
				// Not provisioned for this context.
			}
			if (typeof ctx?.get === "function") {
				try {
					const relaxed = ctx.get(name, false);
					if (relaxed !== undefined && relaxed !== null) return relaxed;
				} catch {
					// Fall through.
				}
				try {
					const strict = ctx.get(name);
					if (strict !== undefined && strict !== null) return strict;
				} catch {
					// Absent.
				}
			}
			return undefined;
		}

		// --- dictionaries: en/zh are the required baselines; ja and ko ride the
		// same keys so every surface is translated in every supported UI language
		// (Korean is registered as a selectable language in `apply`).
		const DICTS = {
			en: {
				"session.delete.action": "Delete session",
				"session.delete.title": "Delete session",
				"session.delete.body": "This permanently deletes \"{title}\" and its local data and cache. This cannot be undone.",
				"session.delete.cancel": "Cancel",
				"session.delete.confirm": "Delete",
				"session.delete.busy": "Deleting…",
				"session.delete.errorRunning": "This session is still running. Stop it first.",
				"session.delete.errorNotFound": "This session no longer exists.",
				"session.delete.errorGeneric": "Could not delete the session.",
				"session.delete.warning": "The session was removed, but some local files could not be deleted. Delete it again to finish.",
				"queue.title": "Outgoing queue",
				"queue.hint": "Send while the assistant is thinking: the message is held here and sent automatically when the current turn ends.",
				"queue.placeholder": "Queue a message",
				"queue.send": "Send",
				"queue.full": "The queue is full ({n}). Remove an item or raise the limit first.",
				"queue.clear": "Clear",
				"queue.remove": "Remove",
				"queue.lengthLabel": "Queue length (1–50)",
				"queue.drainFailed": "The queued message could not be sent. It is back at the head of the queue.",
				"queue.sending": "Sending…",
				"queue.count": "{n}/{max}",
				"session.delete.menu": "Delete session…",

				"user.edit.action": "Edit",
				"user.row.copy": "Copy",
				"user.row.copied": "Copied",
				"user.edit.title": "Edit message",
				"user.edit.hint": "Saving and resending starts a new session from this message, and deletes the original once the edited text was sent.",
				"user.edit.placeholder": "Message text",
				"user.edit.send": "Save and resend",
				"user.edit.busy": "Sending…",
				"user.edit.forkFailed": "Could not create the new session. Nothing was changed.",
				"user.edit.sendFailed": "The new session was created, but the edited message was not sent. Nothing was deleted.",
				"user.edit.deleteFailed": "The edited message was sent, but the original session could not be deleted. Both sessions remain.",
				"user.edit.openChild": "Open the new session",
				"user.edit.running": "This turn is still running. Stop it first.",
				"user.edit.attachments": "Messages with images or files cannot be edited yet.",
				"user.edit.noBoundary": "The first message of a session cannot be edited.",

				"move.action": "Move to workspace…",
				"move.title": "Move to workspace",
				"move.target": "Workspace",
				"move.body": "Move \"{title}\" to another workspace. The session is recreated there with its full history, and the original is then permanently deleted; the session id changes.",
				"move.confirm": "Move",
				"move.busy": "Moving…",
				"move.done": "Session moved.",
				"move.failed": "Could not move the session.",
				"move.sameWorkspace": "This session is already in that workspace.",
				"move.targetNotFound": "That workspace no longer exists.",

				"turn.delete.action": "Delete turn",
				"turn.delete.title": "Delete turn",
				"turn.delete.body": "This turn stays in the transcript, but the model no longer sees it from now on.",
				"turn.delete.confirm": "Delete turn",
				"turn.delete.failed": "Could not delete the turn.",
				"turn.delete.unbalanced": "A tool call in this turn is still open, so the turn cannot be removed.",
				"turn.delete.notFound": "This turn is no longer part of the model context.",

				"turn.deleted.badge": "This turn was deleted.",

				"assistant.edit.action": "Edit reply",
				"assistant.edit.title": "Edit reply",
				"assistant.edit.hint": "The saved text is what the model reads for this reply from now on. The transcript keeps the original text.",
				"assistant.edit.keepsToolCalls": "Tool calls inside this reply are kept.",
				"assistant.edit.save": "Save",
				"assistant.edit.failed": "Could not save the reply.",
				"assistant.edit.notCurrent": "This reply is no longer a current assistant message.",

				"assistant.edited.badge": "Edited",
				"assistant.edited.timeline": "Edit timeline",
				"assistant.edited.current": "Current",
				"assistant.edited.previous": "Previous",
				"assistant.edited.empty": "No earlier versions.",

				"common.cancel": "Cancel",
				"common.close": "Close",
				"common.error": "Something went wrong.",
				"common.sessionNotLive": "The session is not open, so its model context cannot be changed."
			},
			zh: {
				"session.delete.action": "删除会话",
				"session.delete.title": "删除会话",
				"session.delete.body": "将永久删除会话「{title}」及其本地数据和缓存，此操作不可撤销。",
				"session.delete.cancel": "取消",
				"session.delete.confirm": "删除",
				"session.delete.busy": "正在删除…",
				"session.delete.errorRunning": "该会话仍在运行，请先停止。",
				"session.delete.errorNotFound": "该会话已不存在。",
				"session.delete.errorGeneric": "删除会话失败。",
				"session.delete.warning": "会话已移除，但部分本地文件未能删除。请再删除一次以完成清理。",
				"queue.title": "出站队列",
				"queue.hint": "AI 思考时发送：消息暂存在这里，当前轮次结束后自动发送。",
				"queue.placeholder": "排队发送",
				"queue.send": "发送",
				"queue.full": "队列已满（{n}）。请先移除一项或调大上限。",
				"queue.clear": "清空",
				"queue.remove": "移除",
				"queue.lengthLabel": "队列长度（1–50）",
				"queue.drainFailed": "排队的消息发送失败，已放回队首。",
				"queue.sending": "发送中…",
				"queue.count": "{n}/{max}",
				"session.delete.menu": "删除会话…",

				"user.edit.action": "编辑",
				"user.row.copy": "复制",
				"user.row.copied": "已复制",
				"user.edit.title": "编辑消息",
				"user.edit.hint": "保存并重新发送后，将从这条消息开始新建一个会话，并在新消息发送成功后删除原会话。",
				"user.edit.placeholder": "消息内容",
				"user.edit.send": "保存并重新发送",
				"user.edit.busy": "正在发送…",
				"user.edit.forkFailed": "无法创建新会话，未做任何改动。",
				"user.edit.sendFailed": "新会话已创建，但修改后的消息未能发送，未删除任何内容。",
				"user.edit.deleteFailed": "已发送修改后的消息，但无法删除原会话，两个会话都保留。",
				"user.edit.openChild": "打开新会话",
				"user.edit.running": "该轮次仍在运行，请先停止。",
				"user.edit.attachments": "包含图片或文件的消息暂不支持编辑。",
				"user.edit.noBoundary": "会话的第一条消息无法编辑。",

				"move.action": "移动到工作区…",
				"move.title": "移动到工作区",
				"move.target": "工作区",
				"move.body": "将「{title}」移动到其他工作区：会话会连同完整历史在该工作区重建，随后原会话被永久删除，会话 ID 也会改变。",
				"move.confirm": "移动",
				"move.busy": "正在移动…",
				"move.done": "会话已移动。",
				"move.failed": "移动会话失败。",
				"move.sameWorkspace": "该会话已在该工作区中。",
				"move.targetNotFound": "目标工作区已不存在。",

				"turn.delete.action": "删除轮次",
				"turn.delete.title": "删除轮次",
				"turn.delete.body": "该轮次仍会保留在对话记录中，但此后模型不再看到它。",
				"turn.delete.confirm": "删除轮次",
				"turn.delete.failed": "删除轮次失败。",
				"turn.delete.unbalanced": "该轮次中仍有未完成的工具调用，无法删除。",
				"turn.delete.notFound": "该轮次已不在模型上下文中。",

				"turn.deleted.badge": "该轮次已删除。",

				"assistant.edit.action": "编辑回复",
				"assistant.edit.title": "编辑回复",
				"assistant.edit.hint": "保存后的文本是此后模型读到的这条回复，对话记录中仍保留原文。",
				"assistant.edit.keepsToolCalls": "这条回复中的工具调用会原样保留。",
				"assistant.edit.save": "保存",
				"assistant.edit.failed": "保存回复失败。",
				"assistant.edit.notCurrent": "该回复已不是当前的助手消息。",

				"assistant.edited.badge": "已编辑",
				"assistant.edited.timeline": "编辑记录",
				"assistant.edited.current": "当前",
				"assistant.edited.previous": "先前",
				"assistant.edited.empty": "没有更早的版本。",

				"common.cancel": "取消",
				"common.close": "关闭",
				"common.error": "操作失败。",
				"common.sessionNotLive": "该会话未打开，无法修改其模型上下文。"
			},
			ja: {
				"session.delete.action": "セッションを削除",
				"session.delete.title": "セッションを削除",
				"session.delete.body": "セッション「{title}」とそのローカルデータ、キャッシュを完全に削除します。この操作は元に戻せません。",
				"session.delete.cancel": "キャンセル",
				"session.delete.confirm": "削除",
				"session.delete.busy": "削除中…",
				"session.delete.errorRunning": "このセッションはまだ実行中です。先に停止してください。",
				"session.delete.errorNotFound": "このセッションは既に存在しません。",
				"session.delete.errorGeneric": "セッションを削除できませんでした。",
				"session.delete.warning": "セッションは削除されましたが、一部のローカルファイルを削除できませんでした。もう一度削除して完了してください。",
				"queue.title": "送信キュー",
				"queue.hint": "アシスタントが思考中に送信：メッセージはここに保持され、現在のターンが終わると自動送信されます。",
				"queue.placeholder": "キューに送る",
				"queue.send": "送信",
				"queue.full": "キューがいっぱいです（{n}）。先に項目を外すか上限を上げてください。",
				"queue.clear": "空にする",
				"queue.remove": "外す",
				"queue.lengthLabel": "キュー長（1–50）",
				"queue.drainFailed": "キューのメッセージを送信できませんでした。キュー先頭に戻しました。",
				"queue.sending": "送信中…",
				"queue.count": "{n}/{max}",
				"session.delete.menu": "セッションを削除…",

				"user.edit.action": "編集",
				"user.row.copy": "コピー",
				"user.row.copied": "コピーしました",
				"user.edit.title": "メッセージを編集",
				"user.edit.hint": "保存して再送信すると、このメッセージから新しいセッションを作成し、送信が成功した時点で元のセッションを削除します。",
				"user.edit.placeholder": "メッセージ本文",
				"user.edit.send": "保存して再送信",
				"user.edit.busy": "送信中…",
				"user.edit.forkFailed": "新しいセッションを作成できませんでした。変更は加えていません。",
				"user.edit.sendFailed": "新しいセッションは作成されましたが、編集したメッセージを送信できませんでした。何も削除していません。",
				"user.edit.deleteFailed": "編集したメッセージは送信されましたが、元のセッションを削除できませんでした。両方のセッションが残っています。",
				"user.edit.openChild": "新しいセッションを開く",
				"user.edit.running": "このターンはまだ実行中です。先に停止してください。",
				"user.edit.attachments": "画像やファイルを含むメッセージはまだ編集できません。",
				"user.edit.noBoundary": "セッションの最初のメッセージは編集できません。",

				"move.action": "ワークスペースへ移動…",
				"move.title": "ワークスペースへ移動",
				"move.target": "ワークスペース",
				"move.body": "「{title}」を別のワークスペースへ移動します。セッションは履歴ごとそこで再作成され、元のセッションは完全に削除されます（セッション ID は変わります）。",
				"move.confirm": "移動",
				"move.busy": "移動中…",
				"move.done": "セッションを移動しました。",
				"move.failed": "セッションを移動できませんでした。",
				"move.sameWorkspace": "このセッションはすでにそのワークスペースにあります。",
				"move.targetNotFound": "対象のワークスペースはすでに存在しません。",

				"turn.delete.action": "ターンを削除",
				"turn.delete.title": "ターンを削除",
				"turn.delete.body": "このターンはトランスクリプトには残りますが、以後モデルには表示されません。",
				"turn.delete.confirm": "ターンを削除",
				"turn.delete.failed": "ターンを削除できませんでした。",
				"turn.delete.unbalanced": "このターンに未完了のツール呼び出しがあるため、削除できません。",
				"turn.delete.notFound": "このターンはすでにモデルコンテキストにありません。",

				"turn.deleted.badge": "このターンは削除されました。",

				"assistant.edit.action": "返信を編集",
				"assistant.edit.title": "返信を編集",
				"assistant.edit.hint": "保存したテキストが以後モデルの読むこの返信になります。トランスクリプトには元のテキストが残ります。",
				"assistant.edit.keepsToolCalls": "この返信内のツール呼び出しはそのまま保持されます。",
				"assistant.edit.save": "保存",
				"assistant.edit.failed": "返信を保存できませんでした。",
				"assistant.edit.notCurrent": "この返信は現在のアシスタントメッセージではありません。",

				"assistant.edited.badge": "編集済み",
				"assistant.edited.timeline": "編集履歴",
				"assistant.edited.current": "現在",
				"assistant.edited.previous": "以前",
				"assistant.edited.empty": "以前のバージョンはありません。",

				"common.cancel": "キャンセル",
				"common.close": "閉じる",
				"common.error": "問題が発生しました。",
				"common.sessionNotLive": "セッションが開かれていないため、モデルコンテキストを変更できません。"
			},
			ko: {
				"session.delete.action": "세션 삭제",
				"session.delete.title": "세션 삭제",
				"session.delete.body": "세션 \"{title}\"과(와) 로컬 데이터 및 캐시를 영구적으로 삭제합니다. 이 작업은 되돌릴 수 없습니다.",
				"session.delete.cancel": "취소",
				"session.delete.confirm": "삭제",
				"session.delete.busy": "삭제 중…",
				"session.delete.errorRunning": "이 세션은 아직 실행 중입니다. 먼저 중지하세요.",
				"session.delete.errorNotFound": "이 세션은 더 이상 존재하지 않습니다.",
				"session.delete.errorGeneric": "세션을 삭제하지 못했습니다.",
				"session.delete.warning": "세션은 삭제되었지만 일부 로컬 파일을 삭제하지 못했습니다. 한 번 더 삭제하여 마무리하세요.",
				"queue.title": "보내기 대기열",
				"queue.hint": "어시스턴트가 생각 중일 때 보내면: 메시지가 여기에 보관되었다가 현재 턴이 끝나면 자동으로 전송됩니다.",
				"queue.placeholder": "대기열에 보내기",
				"queue.send": "보내기",
				"queue.full": "대기열이 가득 찼습니다({n}). 먼저 항목을 지우거나 한도를 높이세요.",
				"queue.clear": "비우기",
				"queue.remove": "지우기",
				"queue.lengthLabel": "대기열 길이(1~50)",
				"queue.drainFailed": "대기열 메시지를 보내지 못했습니다. 대기열 맨 앞으로 돌아왔습니다.",
				"queue.sending": "보내는 중…",
				"queue.count": "{n}/{max}",
				"session.delete.menu": "세션 삭제…",

				"user.edit.action": "편집",
				"user.row.copy": "복사",
				"user.row.copied": "복사됨",
				"user.edit.title": "메시지 편집",
				"user.edit.hint": "저장하고 다시 보내면 이 메시지부터 새 세션을 만들고, 보낸 뒤 원래 세션을 삭제합니다.",
				"user.edit.placeholder": "메시지 내용",
				"user.edit.send": "저장하고 다시 보내기",
				"user.edit.busy": "보내는 중…",
				"user.edit.forkFailed": "새 세션을 만들지 못했습니다. 아무것도 변경되지 않았습니다.",
				"user.edit.sendFailed": "새 세션은 만들어졌지만 편집한 메시지를 보내지 못했습니다. 아무것도 삭제되지 않았습니다.",
				"user.edit.deleteFailed": "편집한 메시지는 보냈지만 원래 세션을 삭제하지 못했습니다. 두 세션이 모두 남아 있습니다.",
				"user.edit.openChild": "새 세션 열기",
				"user.edit.running": "이 턴은 아직 실행 중입니다. 먼저 중지하세요.",
				"user.edit.attachments": "이미지나 파일이 포함된 메시지는 아직 편집할 수 없습니다.",
				"user.edit.noBoundary": "세션의 첫 메시지는 편집할 수 없습니다.",

				"move.action": "워크스페이스로 이동…",
				"move.title": "워크스페이스로 이동",
				"move.target": "워크스페이스",
				"move.body": "\"{title}\"을(를) 다른 워크스페이스로 이동합니다. 세션은 전체 기록과 함께 그곳에 다시 만들어지고 원래 세션은 영구 삭제됩니다(세션 ID가 바뀝니다).",
				"move.confirm": "이동",
				"move.busy": "이동 중…",
				"move.done": "세션을 이동했습니다.",
				"move.failed": "세션을 이동하지 못했습니다.",
				"move.sameWorkspace": "이 세션은 이미 해당 워크스페이스에 있습니다.",
				"move.targetNotFound": "대상 워크스페이스가 더 이상 존재하지 않습니다.",

				"turn.delete.action": "턴 삭제",
				"turn.delete.title": "턴 삭제",
				"turn.delete.body": "이 턴은 대화 기록에는 남지만, 이후 모델은 이 턴을 보지 않습니다.",
				"turn.delete.confirm": "턴 삭제",
				"turn.delete.failed": "턴을 삭제하지 못했습니다.",
				"turn.delete.unbalanced": "이 턴에 아직 열려 있는 도구 호출이 있어 삭제할 수 없습니다.",
				"turn.delete.notFound": "이 턴은 더 이상 모델 컨텍스트에 없습니다.",

				"turn.deleted.badge": "이 턴은 삭제되었습니다.",

				"assistant.edit.action": "답변 편집",
				"assistant.edit.title": "답변 편집",
				"assistant.edit.hint": "저장한 텍스트가 이후 모델이 읽는 이 답변이 됩니다. 대화 기록에는 원문이 남습니다.",
				"assistant.edit.keepsToolCalls": "이 답변 안의 도구 호출은 그대로 유지됩니다.",
				"assistant.edit.save": "저장",
				"assistant.edit.failed": "답변을 저장하지 못했습니다.",
				"assistant.edit.notCurrent": "이 답변은 더 이상 현재 어시스턴트 메시지가 아닙니다.",

				"assistant.edited.badge": "편집됨",
				"assistant.edited.timeline": "편집 기록",
				"assistant.edited.current": "현재",
				"assistant.edited.previous": "이전",
				"assistant.edited.empty": "이전 버전이 없습니다.",

				"common.cancel": "취소",
				"common.close": "닫기",
				"common.error": "문제가 발생했습니다.",
				"common.sessionNotLive": "세션이 열려 있지 않아 모델 컨텍스트를 변경할 수 없습니다."
			}
		};

		/**
		 * Read one dictionary key, falling back to the English baseline and then
		 * to the key itself when the locale seat is unavailable.
		 * @param t - locale seat of the rendering slot.
		 * @param key - dictionary key without the namespace prefix.
		 * @param fallback - last-resort text.
		 * @returns the line to render.
		 */
		function label(t, key, fallback) {
			const baselines = DICTS.en;
			const plain = fallback !== undefined ? fallback : (baselines[key] !== undefined ? baselines[key] : key);
			if (typeof t !== "function") return plain;
			try {
				const value = t(key);
				return typeof value === "string" && value.length > 0 && value !== key ? value : plain;
			} catch {
				return plain;
			}
		}

		/**
		 * Replace `{name}` placeholders in one dictionary line.
		 * @param text - dictionary line.
		 * @param vars - replacement values by name.
		 * @returns the formatted line.
		 */
		function format(text, vars) {
			if (typeof text !== "string" || vars === undefined || vars === null) return text;
			return text.replace(/\{(\w+)\}/g, (whole, name) => {
				const value = vars[name];
				return value === undefined || value === null ? whole : String(value);
			});
		}

		/**
		 * Subscribe a component to one slice of a plain `{getSnapshot, subscribe}`
		 * source. The value is read at render time and the subscription only bumps a
		 * revision counter, so a render never shows a stale snapshot even between
		 * the commit and the effect that subscribes.
		 * @param source - observable source; absence is treated as "no value".
		 * @param read - selector run against the current snapshot.
		 * @param deps - dependencies that should resubscribe.
		 * @returns the selected value.
		 */
		function useSnapshot(source, read, deps) {
			const [, setRevision] = React.useState(0);
			React.useEffect(() => {
				if (typeof source?.subscribe !== "function") return undefined;
				return source.subscribe(() => { setRevision(revision => revision + 1); });
				// `read` is recreated per render on purpose: only the caller's deps
				// decide when to resubscribe.
				// eslint-disable-next-line react-hooks/exhaustive-deps
			}, deps);
			return read();
		}

		/**
		 * Subscribe a component to a core store through React's external store hook.
		 * @param store - `{getSnapshot, subscribe}` source with stable identity.
		 * @returns the current snapshot.
		 */
		function useStore(store) {
			return React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
		}

		/**
		 * Create one observable snapshot store.
		 * @param initial - starting snapshot.
		 * @returns the store plus a writer.
		 */
		function createStore(initial) {
			let value = initial;
			const listeners = new Set();
			return {
				getSnapshot: () => value,
				subscribe: (listener) => {
					listeners.add(listener);
					return () => { listeners.delete(listener); };
				},
				set: (next) => {
					if (next === value) return;
					value = next;
					listeners.forEach(listener => listener());
				}
			};
		}

		// --- transient notice: one line at a time, auto-dismissed.
		const NOTICE_MS = 6000;
		const noticeStore = (() => {
			const store = createStore(null);
			let timer = null;
			return {
				getSnapshot: store.getSnapshot,
				subscribe: store.subscribe,
				show: (text) => {
					if (typeof text !== "string" || text.length === 0) return;
					store.set({ id: Date.now() + Math.random(), text });
					if (timer !== null) clearTimeout(timer);
					timer = setTimeout(() => {
						timer = null;
						store.set(null);
					}, NOTICE_MS);
				}
			};
		})();

		// --- dialog host: one modal at a time, driven by the overlay section.
		const dialogStore = (() => {
			const store = createStore(null);
			return {
				getSnapshot: store.getSnapshot,
				subscribe: store.subscribe,
				open: (request) => { store.set(request); },
				close: () => { store.set(null); }
			};
		})();

		// --- `/records` store: host-recorded edits, edit history, deleted turns.
		const EMPTY_RECORDS = Object.freeze({ edits: [], editHistory: [], deletedTurns: [] });
		const recordsStore = (() => {
			/** @type {Map<string, object>} */
			const values = new Map();
			/** @type {Map<string, Set<() => void>>} */
			const listeners = new Map();
			/** @type {Map<string, Promise<void>>} */
			const inflight = new Map();

			const notify = (sessionId) => {
				const set = listeners.get(sessionId);
				if (set !== undefined) set.forEach(listener => listener());
			};

			const read = (sessionId) => values.get(sessionId) ?? EMPTY_RECORDS;

			const freeze = (payload) => Object.freeze({
				edits: Object.freeze(Array.isArray(payload?.edits) ? payload.edits.slice() : []),
				editHistory: Object.freeze(Array.isArray(payload?.editHistory) ? payload.editHistory.slice() : []),
				deletedTurns: Object.freeze(Array.isArray(payload?.deletedTurns) ? payload.deletedTurns.slice() : [])
			});

			const subscribe = (sessionId, listener) => {
				let set = listeners.get(sessionId);
				if (set === undefined) {
					set = new Set();
					listeners.set(sessionId, set);
				}
				set.add(listener);
				return () => {
					set.delete(listener);
					if (set.size === 0) listeners.delete(sessionId);
				};
			};

			const load = (sessionId) => {
				if (typeof sessionId !== "string" || sessionId.length === 0) return Promise.resolve();
				const running = inflight.get(sessionId);
				if (running !== undefined) return running;
				const task = call("/records?sessionId=" + encodeURIComponent(sessionId))
					.then((result) => {
						if (result.status === 200 && result.json !== null && result.json.ok === true) {
							values.set(sessionId, freeze(result.json));
							notify(sessionId);
						}
					})
					.catch((reason) => {
						// A failed read keeps the previous value: the badge and the
						// timeline never flicker on a transient error.
						console.error("dsh-next-session-kit: records read failed", reason);
					})
					.finally(() => { inflight.delete(sessionId); });
				inflight.set(sessionId, task);
				return task;
			};

			return {
				getSnapshot: read,
				subscribe,
				load,
				/** Current value of one session without subscribing. */
				peek: read
			};
		})();

		/**
		 * Subscribe a component to one session's `/records` value and keep it warm.
		 * @param sessionId - session whose records are read.
		 * @returns `{edits, editHistory, deletedTurns}` (frozen; empty while unknown).
		 */
		function useRecords(sessionId) {
			const subscribe = React.useCallback(
				(listener) => (typeof sessionId === "string" && sessionId.length > 0 ? recordsStore.subscribe(sessionId, listener) : () => { }),
				[sessionId]
			);
			const getSnapshot = React.useCallback(() => recordsStore.getSnapshot(sessionId), [sessionId]);
			const value = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
			React.useEffect(() => {
				if (typeof sessionId === "string" && sessionId.length > 0) void recordsStore.load(sessionId);
			}, [sessionId]);
			return value;
		}

		/**
		 * Call one host route with JSON in and JSON out. Never throws on an HTTP
		 * error: the caller reads `status` and `json.ok`.
		 * @param path - route path beginning with `/`.
		 * @param body - JSON body; omitted means a GET.
		 * @param options - optional method override.
		 * @returns the response status and parsed JSON (null when the body is not JSON).
		 */
		async function call(path, body, options) {
			const method = options?.method ?? (body === undefined ? "GET" : "POST");
			const headers = { accept: "application/json" };
			const init = { method, credentials: "same-origin", headers };
			if (body !== undefined && method !== "GET") {
				headers["content-type"] = "application/json";
				init.body = JSON.stringify(body);
			}
			// Resolve against the document base: the shared `/api` channel is what
			// DSH's own client calls, and a leading slash would leave a sub-path
			// mount (`https://host/app/Harness/dsh/`) and hit the proxy's own 404.
			const url = new URL(ROUTE + path, document.baseURI).href;
			const response = await fetch(url, init);
			// Read as text first: a non-JSON answer (a proxy's HTML page, an empty
			// body) is a routing failure, and its first bytes are what identifies
			// where the request actually landed. A failed request is logged so the
			// host log carries the URL and status a screenshot cannot show.
			let text = "";
			try {
				text = await response.text();
			} catch {
				text = "";
			}
			let json = null;
			try {
				json = text === "" ? null : JSON.parse(text);
			} catch {
				json = null;
			}
			if (!response.ok) {
				console.warn("dsh-next-session-kit: " + method + " " + url + " -> HTTP " + response.status
					+ " " + (json === null ? text.slice(0, 200) : JSON.stringify(json).slice(0, 200)));
			}
			return { status: response.status, json, text };
		}

		/**
		 * Whether a host answer is the success branch.
		 * @param result - one {@link call} result.
		 * @returns true for a 2xx `{ok:true}` answer.
		 */
		function ok(result) {
			return result !== null && result !== undefined
				&& result.status >= 200 && result.status < 300
				&& result.json !== null && result.json !== undefined && result.json.ok === true;
		}

		/**
		 * Host error code of one failed answer.
		 * @param result - one {@link call} result.
		 * @returns the code, or undefined.
		 */
		function failureCode(result) {
			const code = result?.json?.error;
			return typeof code === "string" && code.length > 0 ? code : undefined;
		}

		/**
		 * Host error message of one failed answer.
		 * @param result - one {@link call} result.
		 * @returns the message, or a status-only line.
		 */
		function failureMessage(result) {
			const message = result?.json?.message;
			if (typeof message === "string" && message.length > 0) return message;
			const code = failureCode(result);
			return "HTTP " + String(result?.status) + (code === undefined ? "" : " " + code);
		}

		// --- inline glyphs: shipped 16px artwork at the 14/17px action sizes.
		function svg(paths, size, strokeWidth) {
			return React.createElement(
				"svg",
				{
					width: size, height: size, viewBox: "0 0 16 16", fill: "none",
					xmlns: "http://www.w3.org/2000/svg", "aria-hidden": "true", strokeWidth
				},
				paths.map(d => React.createElement("path", { key: d, d, stroke: "currentColor" }))
			);
		}

		/** Trash glyph (`IconTrashOutlineRegular` artwork). */
		function TrashGlyph({ size = 17 }) {
			return svg([
				"M1.28149 3.88831H14.7187",
				"M5.41602 3.88833V2.47962C5.41602 2.29282 5.52492 2.11366 5.71876 1.98157C5.9126 1.84948 6.17551 1.77527 6.44964 1.77527H9.55053C9.82466 1.77527 10.0876 1.84948 10.2814 1.98157C10.4753 2.11366 10.5842 2.29282 10.5842 2.47962V3.88833",
				"M2.57349 3.88831L3.19366 13.2943C3.21937 13.5502 3.33952 13.7872 3.53065 13.9593C3.72178 14.1313 3.97016 14.2259 4.22729 14.2246H11.7728C12.0299 14.2259 12.2783 14.1313 12.4694 13.9593C12.6605 13.7872 12.7807 13.5502 12.8064 13.2943L13.4266 3.88831",
				"M6.44946 6.98926V11.1238",
				"M9.55054 6.98926V11.1238"
			], size, 1);
		}

		/** Pencil glyph (`IconEditOutlineRegular` artwork). */
		function PencilGlyph({ size = 17 }) {
			return svg([
				"M11.3306 1.76961C11.5634 1.53679 11.8799 1.40747 12.2083 1.40747C12.5368 1.40747 12.8532 1.53679 13.0861 1.76961L14.2304 2.91393C14.4632 3.14676 14.5925 3.46321 14.5925 3.79164C14.5925 4.12007 14.4632 4.43652 14.2304 4.66935L5.58433 13.3154C5.42855 13.471 5.23532 13.5842 5.02359 13.6435L1.90074 14.5086C1.74418 14.5519 1.57896 14.5068 1.46496 14.3928C1.35095 14.2788 1.30585 14.1136 1.34918 13.957L2.21424 10.8342C2.2736 10.6224 2.38678 10.4292 2.54238 10.2734L11.3306 1.76961Z",
				"M10.3733 2.91394L13.0862 5.62683"
			], size, 1);
		}

		/** Copy glyph (`IconCopyOutlineRegular` artwork). */
		function CopyGlyph({ size = 15 }) {
			return svg([
				"M5.41667 5.41667H12.5833C13.0899 5.41667 13.5 5.82681 13.5 6.33333V13.5C13.5 14.0065 13.0899 14.4167 12.5833 14.4167H5.41667C4.91015 14.4167 4.5 14.0065 4.5 13.5V6.33333C4.5 5.82681 4.91015 5.41667 5.41667 5.41667Z",
				"M2.5 10.9167C2.15717 10.9167 1.82838 10.7805 1.58579 10.5379C1.34321 10.2953 1.20701 9.9665 1.20701 9.62367V2.41667C1.20701 1.61012 1.86046 0.956667 2.66699 0.956667H9.87401C10.6795 0.956667 11.333 1.61012 11.333 2.41667V2.5"
			], size, 1);
		}

		/** Check glyph (`IconCheckOutlineRegular` artwork). */
		function CheckGlyph({ size = 15 }) {
			return svg([
				"M2.5 8.5L6 12L13.5 4"
			], size, 1.5);
		}

		/**
		 * One icon-metric action button (28px box, 17px glyph).
		 * @param props - accessible label, glyph, click handler, disabled flag.
		 */
		function IconButton({ label: text, glyph, onClick, disabled, className }) {
			return React.createElement(
				"button",
				{
					type: "button",
					className: cls("icon") + (typeof className === "string" && className.length > 0 ? " " + className : ""),
					title: text,
					"aria-label": text,
					disabled: disabled === true,
					onClick
				},
				glyph
			);
		}

		/**
		 * Hand-built modal: fixed viewport layer, masked backdrop, l2 card. Escape
		 * and the mask close only while not busy; every action button is disabled
		 * while busy so a double submit cannot reach the host twice.
		 * @param props - title, body text, children, action descriptors, busy and
		 * error/status lines, and the close handler.
		 */
		function Dialog({ title, body, hint, children, actions, busy, status, error, onClose, id }) {
			const cardRef = React.useRef(null);
			const titleId = NS + "-dialog-title-" + String(id ?? "0");
			React.useEffect(() => {
				const card = cardRef.current;
				if (card === null) return;
				const target = card.querySelector("[data-autofocus]") ?? card.querySelector("textarea, input, button:not(:disabled)");
				if (target !== null && typeof target.focus === "function") target.focus();
			}, []);
			React.useEffect(() => {
				if (busy === true) return undefined;
				const onKeyDown = (event) => {
					if (event.key !== "Escape") return;
					event.preventDefault();
					onClose?.();
				};
				document.addEventListener("keydown", onKeyDown);
				return () => { document.removeEventListener("keydown", onKeyDown); };
			}, [busy, onClose]);
			const buttons = (actions ?? []).filter(Boolean).map((action) => React.createElement(
				"button",
				{
					key: action.key ?? action.label,
					type: "button",
					className: cls("button") + (action.primary === true ? " " + cls("primary") : "") + (action.danger === true ? " " + cls("danger") : ""),
					disabled: busy === true || action.disabled === true,
					onClick: action.onClick
				},
				action.label
			));
			return React.createElement(
				"div",
				{ className: cls("overlay") },
				React.createElement("div", {
					className: cls("mask"),
					onClick: () => { if (busy !== true) onClose?.(); }
				}),
				React.createElement(
					"div",
					{
						ref: cardRef,
						className: cls("card"),
						role: "dialog",
						"aria-modal": "true",
						"aria-labelledby": titleId
					},
					React.createElement("h2", { id: titleId, className: cls("title") }, title),
					body === undefined || body === null
						? null
						: React.createElement("p", { className: cls("body") }, body),
					hint === undefined || hint === null
						? null
						: React.createElement("p", { className: cls("hint") }, hint),
					children,
					status === undefined || status === null ? null : React.createElement("div", { className: cls("status"), role: "status" }, status),
					error === undefined || error === null ? null : React.createElement("p", { className: cls("error"), role: "alert" }, error),
					buttons.length === 0 ? null : React.createElement("div", { className: cls("actions") }, buttons)
				)
			);
		}

		/**
		 * `shell.overlay` entry rendering the active dialog. One entry serves every
		 * section: a section opens a dialog through `K.dialogs.open` and the entry
		 * mounts that component with the locale seat bound to this package.
		 * @param props - locale seat of the overlay slot.
		 */
		function DialogLayer({ t }) {
			const request = useStore(dialogStore);
			if (request === null) return null;
			const Component = request.component;
			return React.createElement(Component, Object.assign({}, request.props, {
				key: request.key,
				t,
				close: dialogStore.close
			}));
		}

		/**
		 * `shell.overlay` entry rendering the transient notice.
		 * @param props - locale seat of the overlay slot.
		 */
		function NoticeLayer() {
			const notice = useStore(noticeStore);
			if (notice === null) return null;
			return React.createElement("div", { className: cls("toast"), role: "status" }, notice.text);
		}

		/**
		 * Register the frame-wide entries shared by every section.
		 * @param ctx - client plugin context.
		 */
		function registerChrome(ctx) {
			ctx.effect(() => ctx.slots.inject("shell.overlay", () => ctx.slots.register({
				name: "shell.overlay",
				id: NS + ".overlay.dialog",
				order: 150,
				locale: NS
			}, DialogLayer)), NS + ": dialog layer");

			ctx.effect(() => ctx.slots.inject("shell.overlay", () => ctx.slots.register({
				name: "shell.overlay",
				id: NS + ".overlay.notice",
				order: 160,
				locale: NS
			}, NoticeLayer)), NS + ": notice layer");
		}

		// --- the shared surface every section builds on.
		const K = {
			NS,
			ROUTE,
			PREFIX,
			cls,
			label,
			t: (t, key) => label(t, key),
			format,
			call,
			ok,
			failureCode,
			failureMessage,
			records: recordsStore,
			useRecords,
			notice: (text) => { noticeStore.show(text); },
			dialogs: dialogStore,
			Dialog,
			IconButton,
			glyphs: {
				trash: (size) => React.createElement(TrashGlyph, { size }),
				pencil: (size) => React.createElement(PencilGlyph, { size })
			},
			useSnapshot,
			useStore,
			registerChrome
		};

		/** Join the unbroken text blocks of one user message with newlines. */
		function messageText(blocks) {
			const parts = [];
			for (const block of Array.isArray(blocks) ? blocks : []) {
				if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
			}
			return parts.join("\n");
		}

		/** Whether one message carries image/file blocks this version cannot resend. */
		function hasAttachments(blocks) {
			for (const block of Array.isArray(blocks) ? blocks : []) {
				if (block?.type !== undefined && block.type !== "text") return true;
			}
			return false;
		}

		// =====================================================================
		// ===== SECTION: session delete =====
		// =====================================================================
		//
		// The v0.1.0 feature: a trash button on ARCHIVED sidebar rows and one
		// confirmation dialog. The host purges the data and broadcasts
		// `api-session/removed`, which is what removes the row; this bundle never
		// refreshes the session list (a refresh folds the still-resident in-memory
		// session back in).

		/**
		 * Map one failed `/delete` answer to the user-facing line. The host codes are
		 * the contract: 409 while the session still runs, 404 when it is gone.
		 * @param result - failed {@link call} result.
		 * @param t - locale seat.
		 * @returns the line to show in the dialog's error slot.
		 */
		function deleteFailureText(result, t) {
			const code = K.failureCode(result);
			if (result?.status === 409 || code === "session_running") {
				return K.label(t, "session.delete.errorRunning");
			}
			// Only the host's own JSON answer means "that session is gone". A 404
			// without it is a routing failure — a reverse proxy answering with
			// its own 404 page — and reporting that as a missing session sent
			// the user chasing a ghost while the row stayed put.
			if (code === "not_found") return K.label(t, "session.delete.errorNotFound");
			return K.label(t, "session.delete.errorGeneric");
		}

		/**
		 * Register the archived-row button and its confirmation. Both components
		 * close over the plugin context, so they are declared inside the section.
		 * @param ctx - client plugin context.
		 */
		function sessionDeleteSection(ctx) {
			/**
			 * Confirmation dialog for one session. The only delete entry is the
			 * session context-menu item below; this dialog is what it opens.
			 * @param props - session identity, display title, locale seat and host close.
			 */
			function DeleteSessionDialog({ sessionId, displayTitle, t, close }) {
				const [busy, setBusy] = React.useState(false);
				const [error, setError] = React.useState(null);
				const mounted = React.useRef(true);
				React.useEffect(() => () => { mounted.current = false; }, []);

				const confirm = () => {
					setBusy(true);
					setError(null);
					void K.call("/delete", { sessionId }).then((result) => {
						if (!mounted.current) return;
						if (!K.ok(result)) {
							setBusy(false);
							setError(deleteFailureText(result, t));
							return;
						}
						// A purge that failed on a busy file still removed the row
						// (archived + broadcast); say so instead of hiding it silently.
						if (result.json?.warning === "purge_failed") {
							K.notice(K.label(t, "session.delete.warning"));
						}
						// No sessions.refresh(): the host emits `api-session/removed`
						// after the purge, and that broadcast is what removes the row.
						close();
					}).catch((reason) => {
						console.error("dsh-next-session-kit: delete failed", reason);
						if (!mounted.current) return;
						setBusy(false);
						setError(K.label(t, "session.delete.errorGeneric"));
					});
				};

				return React.createElement(K.Dialog, {
					id: sessionId,
					title: K.label(t, "session.delete.title"),
					body: K.format(K.label(t, "session.delete.body"), { title: displayTitle }),
					busy,
					status: busy ? K.label(t, "session.delete.busy") : null,
					error,
					onClose: close,
					actions: [
						{ label: K.label(t, "session.delete.cancel"), onClick: () => { if (!busy) close(); } },
						{ label: K.label(t, "session.delete.confirm"), danger: true, onClick: confirm }
					]
				});
			}

			// One delete entry only: the session context menu. DSH has no separate
			// "archived sessions" container — archived sessions are ordinary rows
			// that the sidebar hides by default — so a row button would be invisible
			// until the user changes the archived filter. The menu item is reachable
			// on every session, right below the shipped Archive item.
			const bound = typeof ctx.locale?.bind === "function" ? ctx.locale.bind(NS) : undefined;

			/** Session title as the list snapshot reports it. */
			const titleOf = (sessionId) => {
				const summary = ctx.sessions?.list?.getSnapshot?.()?.byId?.[sessionId];
				const title = summary?.displayTitle ?? summary?.title;
				return typeof title === "string" && title.length > 0 ? title : sessionId;
			};

			ctx.effect(() => ctx.contextMenus.register({
				id: NS + ".delete",
				target: "session",
				order: 700,
				observe: () => [ctx.workspaces.list, ctx.sessions.list, ctx.locale],
				resolve: (target) => {
					const sessionId = target?.sessionId;
					if (typeof sessionId !== "string" || sessionId.length === 0) return [];
					return [{
						id: "delete",
						label: K.label(bound, "session.delete.menu"),
						// Same after-content group as the shipped Archive item (order
						// 600) and this plugin's Move item (order 650), so Delete
						// sits directly below Move.
						afterContent: true,
						run: () => {
							K.dialogs.open({
								key: "delete:" + sessionId,
								component: DeleteSessionDialog,
								props: { sessionId, displayTitle: target.displayTitle ?? titleOf(sessionId) }
							});
						}
					}];
				}
			}), NS + ": delete session menu");
		}

		// =====================================================================
		// ===== SECTION: edit user message =====
		// =====================================================================
		//
		// DSH has no in-place edit of a sent message, so an edit is a new timeline:
		// the official client services fork the session before the message, open
		// the child, send the edited text there, and only then delete the original.
		//
		// Seat: `conversation.chat.turnTail` (list, session scope), not
		// `conversation.chat.user.before`. The chain seat above the user bubble is
		// offered only the durable message `source` and the row kind — no seq, no
		// turn, no node — and the Chat row provides no React context or hook for
		// them (MessageItem renders the chain with owner props alone). The turn-tail
		// seat carries the resolved `turn` and `seq`, and `useChat` locates that
		// turn's user message, which is exactly the identity the fork needs.

		/** Poll interval while waiting for the forked child to open. */
		const BINDING_POLL_MS = 200;
		/** Upper bound for the child open wait, per the host contract. */
		const BINDING_TIMEOUT_MS = 15000;

		/** Promise-based pause. */
		function sleep(ms) {
			return new Promise((resolve) => { setTimeout(resolve, ms); });
		}

		/** Number behind a TurnLocation-shaped owner prop. */
		function turnNumberOf(value) {
			if (typeof value === "number") return value;
			if (value !== null && typeof value === "object" && typeof value.turn === "number") return value.turn;
			return undefined;
		}

		/** Turn number of one Chat node location. */
		function locationTurn(location) {
			if (location === null || typeof location !== "object") return undefined;
			if (location.kind !== "turn" && location.kind !== "step") return undefined;
			return turnNumberOf(location.turn);
		}

		/**
		 * Find the human message that opened one turn: the earliest `user` row whose
		 * location names that turn (steering rows are `steering`, so they never win).
		 * @param snapshot - Chat snapshot.
		 * @param turn - resolved turn number.
		 * @returns the durable user node, or undefined.
		 */
		function findTurnUserMessage(snapshot, turn) {
			if (snapshot === null || snapshot === undefined || turn === undefined) return undefined;
			let best;
			for (const node of snapshot.nodes.values()) {
				if (node.kind !== "user") continue;
				if (locationTurn(node.location) !== turn) continue;
				if (best === undefined || node.seq < best.seq) best = node;
			}
			return best;
		}

		/**
		 * Wait until the forked child has a live binding whose history is open.
		 * @param sessions - `ctx.sessions`.
		 * @param childId - forked session identity.
		 * @param timeoutMs - upper bound.
		 * @returns the binding, or undefined on timeout.
		 */
		async function waitForBinding(sessions, childId, timeoutMs) {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				const binding = sessions.binding(childId);
				if (binding !== undefined && binding !== null) {
					const snapshot = binding.session.getSnapshot();
					if (snapshot?.openState === "open") return binding;
				}
				await sleep(BINDING_POLL_MS);
			}
			return undefined;
		}

		/**
		 * Run the new-timeline edit in the mandatory order. Nothing is deleted until
		 * every earlier step succeeded.
		 * @param ctx - client plugin context.
		 * @param request - original session, message seq, edited text.
		 * @returns the forked child identity.
		 * @throws an Error tagged with `stage` (`boundary`/`fork`/`open`/`send`/`delete`) and `childId`.
		 */
		async function runEditFlow(ctx, request) {
			const { sessionId, userSeq, text } = request;
			const atSeq = userSeq - 1;
			if (!Number.isInteger(userSeq) || atSeq < 0) {
				throw Object.assign(new Error("no event before the message"), { stage: "boundary" });
			}
			const sessions = ctx.sessions;
			const workspace = serviceOf(ctx, "uiWorkspace");
			let childId;
			try {
				// (a) fork at the event before the message. Any existing event seq is a
				// legal inclusive cut; the host balances an open tail with synthetic
				// closers, so `userSeq - 1` (usually that turn's `turn/start`) is accepted.
				childId = await sessions.fork({
					sessionId,
					atSeq,
					increaseTitle: false,
					onCreated: (created) => { childId = created; }
				});
			} catch (cause) {
				throw Object.assign(new Error("fork failed: " + String(cause)), { stage: "fork", cause });
			}
			// (b) show the child.
			try {
				if (workspace === undefined || workspace === null) throw new Error("uiWorkspace is unavailable");
				workspace.openSession(childId);
			} catch (cause) {
				throw Object.assign(new Error("open failed: " + String(cause)), { stage: "open", cause, childId });
			}
			// (c) send the edited text into the child.
			let binding;
			try {
				binding = await waitForBinding(sessions, childId, BINDING_TIMEOUT_MS);
				if (binding === undefined) throw new Error("session " + String(childId) + " did not open in time");
			} catch (cause) {
				throw Object.assign(new Error("binding failed: " + String(cause)), { stage: "send", cause, childId });
			}
			let accepted = false;
			try {
				const result = await binding.session.prompt([{ type: "text", text }], "queue");
				accepted = result !== null && result !== undefined && result.ok === true;
			} catch (cause) {
				throw Object.assign(new Error("prompt failed: " + String(cause)), { stage: "send", cause, childId });
			}
			if (!accepted) {
				throw Object.assign(new Error("prompt rejected"), { stage: "send", childId });
			}
			// (d) only now: purge the original.
			const deleted = await K.call("/delete", { sessionId });
			if (!K.ok(deleted)) {
				throw Object.assign(new Error("delete failed: " + K.failureMessage(deleted)), {
					stage: "delete",
					childId,
					result: deleted
				});
			}
			return childId;
		}

		/**
		 * Build the "Edit" action of a sent user message (plus its dialog), and
		 * register the row that carries it directly under the user's own bubble.
		 *
		 * Seat: the keyed `conversation.chat.node` entry for `user`, re-registered
		 * here at a negative priority so this bundle's row renders instead of the
		 * shipped one (the shipped renderer is not exported and cannot be composed).
		 * The shipped row places its actions below the bubble
		 * (`UserStyleBubble` renders the chain seat, then the bubble, then
		 * `actions?.(text)`), but that actions row is a hard-coded
		 * `MessageIconActions` with no slot, so the only way to put a control under
		 * the user's own message is to own the row. The bubble itself is still the
		 * official Factory (`conversation.chat.user.content`).
		 *
		 * Not re-rendered here: the chain seat `conversation.chat.user.before`
		 * (the plugin's entry cannot declare that already-declared child). Other
		 * plugins' contributions above the bubble therefore do not show on user
		 * rows while this bundle is active; steering and pending rows are unaffected
		 * because they use the shipped entry.
		 * @param ctx - client plugin context.
		 * @returns `{action}` — the edit button component the row renders.
		 */
		function editUserMessageSection(ctx) {
			/**
			 * "Edit" for one durable user message. Takes the message identity from
			 * the node itself (`data.seq`), not from a turn lookup.
			 * @param props - node data, standard session props and the locale seat.
			 */
			function EditUserMessageAction({ node, t, sessionId, useSession, useChat }) {
				const running = useSession(snapshot => snapshot.running === true);
				const lastTurn = useChat(snapshot => snapshot.timeline?.turnOrder?.at(-1));
				const blocks = node?.data?.content ?? [];
				const seq = node?.data?.seq;
				const turnNumber = locationTurn(node?.location);
				if (typeof seq !== "number") return null;
				return React.createElement(K.IconButton, {
					label: K.label(t, "user.edit.action"),
					glyph: React.createElement(PencilGlyph, { size: 17 }),
					onClick: () => {
						// Attachment messages cannot be resent by this version; an edit
						// would silently drop the image/file blocks.
						if (hasAttachments(blocks)) {
							K.notice(K.label(t, "user.edit.attachments"));
							return;
						}
						// A turn that is still producing output cannot be re-cut safely.
						if (running && (lastTurn === undefined || lastTurn === turnNumber)) {
							K.notice(K.label(t, "user.edit.running"));
							return;
						}
						K.dialogs.open({
							key: "edit:" + sessionId + ":" + String(seq),
							component: EditUserMessageDialog,
							props: {
								sessionId,
								userSeq: seq,
								original: messageText(blocks)
							}
						});
					}
				});
			}

			/**
			 * Dialog for one edited user message: prefill, cancel, "Save and resend".
			 * @param props - original identity, current text, locale seat and host close.
			 */
			function EditUserMessageDialog({ sessionId, userSeq, original, t, close }) {
				const [value, setValue] = React.useState(original);
				const [busy, setBusy] = React.useState(false);
				const [error, setError] = React.useState(null);
				const [childId, setChildId] = React.useState(null);
				const mounted = React.useRef(true);
				React.useEffect(() => () => { mounted.current = false; }, []);

				const sendable = value.trim().length > 0 && !busy;

				const submit = () => {
					if (!sendable) return;
					setBusy(true);
					setError(null);
					void runEditFlow(ctx, { sessionId, userSeq, text: value }).then((created) => {
						if (!mounted.current) return;
						setChildId(created);
						close();
					}).catch((failure) => {
						console.error("dsh-next-session-kit: edit message failed", failure);
						if (!mounted.current) return;
						setBusy(false);
						if (failure?.childId !== undefined) setChildId(failure.childId);
						const stage = failure?.stage;
						if (stage === "boundary") setError(K.label(t, "user.edit.noBoundary"));
						else if (stage === "fork" || stage === "open") setError(K.label(t, "user.edit.forkFailed"));
						else if (stage === "send") setError(K.label(t, "user.edit.sendFailed"));
						else if (stage === "delete") setError(K.label(t, "user.edit.deleteFailed"));
						else setError(K.label(t, "common.error"));
					});
				};

				const actions = [
					{ label: K.label(t, "common.cancel"), onClick: () => { if (!busy) close(); } },
					childId !== null && error !== null
						? {
							key: "openChild",
							label: K.label(t, "user.edit.openChild"),
							onClick: () => {
								const workspace = serviceOf(ctx, "uiWorkspace");
								if (workspace !== undefined && workspace !== null) workspace.openSession(childId);
								close();
							}
						}
						: null,
					{ label: K.label(t, "user.edit.send"), primary: true, disabled: !sendable, onClick: submit }
				];

				return React.createElement(K.Dialog, {
					id: String(sessionId) + ":" + String(userSeq),
					title: K.label(t, "user.edit.title"),
					hint: K.label(t, "user.edit.hint"),
					busy,
					status: busy ? K.label(t, "user.edit.busy") : null,
					error,
					onClose: close,
					actions,
					children: React.createElement("textarea", {
						className: cls("field"),
						"data-autofocus": "true",
						"aria-label": K.label(t, "user.edit.placeholder"),
						placeholder: K.label(t, "user.edit.placeholder"),
						value,
						rows: 6,
						disabled: busy,
						onChange: (event) => { setValue(event.target.value); }
					})
				});
			}

			/**
			 * Split one user message's blocks the way the shipped row does: joined
			 * text, image/file attachments, everything else (UserContent.tsx consumes
			 * exactly this shape through the `conversation.chat.user.content` Factory).
			 * @param content - raw `node.data.content`.
			 * @returns `{text, attachments, rest}`.
			 */
			function userContentParts(content) {
				const texts = [];
				const attachments = [];
				const rest = [];
				for (const block of Array.isArray(content) ? content : []) {
					if (block?.type === "text" && typeof block.text === "string") texts.push(block.text);
					else if (block?.type === "image" && block.attachment !== undefined) {
						attachments.push({ type: "image", image: { attachment: block.attachment } });
					} else if (block?.type === "file" && block.attachment !== undefined) {
						attachments.push({ type: "file", file: block.attachment });
					} else rest.push(block);
				}
				return { text: texts.join(""), attachments, rest };
			}

			/**
			 * The user row this bundle renders in place of the shipped one: the
			 * official bubble Factory, then an actions row under it with Copy and
			 * Edit. Layout mirrors the shipped `.userRow`/`.actions` metrics; the
			 * hover reveal is driven by the framework's own
			 * `[data-chat-flow-kind='user']` wrapper (ChatNodeSeat), so the row
			 * stays visible on hoverless devices and on the latest message.
			 * @param props - keyed node owner share, Factory faces, session props.
			 */
			function UserMessageRow({ node, renderFactorySlot, loadImage, t, sessionId, useChat, useSession }) {
				const [copied, setCopied] = React.useState(false);
				React.useEffect(() => {
					if (!copied) return undefined;
					const timer = setTimeout(() => { setCopied(false); }, 1500);
					return () => { clearTimeout(timer); };
				}, [copied]);
				if (node === undefined || node === null) return null;
				const data = node.data ?? {};
				const parts = userContentParts(data.content);
				const prepared = {
					text: parts.text,
					attachments: parts.attachments,
					extraBlocks: parts.rest,
					...(data.referenceLabels === undefined ? {} : { referenceLabels: data.referenceLabels })
				};
				const copy = () => {
					const text = messageText(data.content);
					const done = () => { setCopied(true); };
					const fallback = () => {
						const area = document.createElement("textarea");
						area.value = text;
						area.setAttribute("readonly", "");
						area.style.position = "fixed";
						area.style.opacity = "0";
						document.body.appendChild(area);
						area.select();
						try { document.execCommand("copy"); done(); } catch { /* clipboard unavailable */ }
						document.body.removeChild(area);
					};
					const clipboard = globalThis.navigator?.clipboard;
					if (clipboard !== undefined && typeof clipboard.writeText === "function") {
						clipboard.writeText(text).then(done, fallback);
					} else fallback();
				};
				const copyLabel = K.label(t, copied ? "user.row.copied" : "user.row.copy");
				return React.createElement("div", { className: cls("userRow") },
					renderFactorySlot("conversation.chat.user.content", {
						content: prepared,
						loadImage,
						facts: data.skillNames === undefined ? {} : { sessionLabels: data.skillNames },
						interactive: true
					}),
					React.createElement("div", { className: cls("userActions"), "data-clock": "start" },
						React.createElement(K.IconButton, {
							label: copyLabel,
							glyph: React.createElement(copied ? CheckGlyph : CopyGlyph, { size: 15 }),
							onClick: copy
						}),
						// Steering rows share this renderer but are not durable user
						// messages, so they keep the bubble and Copy only.
						node.kind === "user"
							? React.createElement(EditUserMessageAction, { node, t, sessionId, useChat, useSession })
							: null
					)
				);
			}

			ctx.effect(() => ctx.slots.inject("conversation.chat.node", () => ctx.slots.register({
				name: "conversation.chat.node",
				key: "user",
				locale: NS,
				// Negative priority: the lowest priority renders, so this entry
				// shadows the shipped `user` renderer while the plugin is loaded and
				// the shipped one resumes when it is disposed.
				priority: -1
			}, UserMessageRow)), NS + ": user row with edit action");

			return { action: EditUserMessageAction };
		}

		// =====================================================================
		// ===== SECTION: turn actions =====
		// =====================================================================
		//
		// ONE entry in `conversation.chat.turnTail` (list, session scope) renders the
		// whole action row of a finished turn: Edit (the turn's user message, built by
		// the edit-user section above), Delete turn, Edit reply, the records badges and
		// the expandable edit timeline.
		//
		// Both writes here only change what the MODEL sees (`lib/turns.js` appends a
		// `compaction/prune` replacement; `lib/assistant-edit.js` registers an
		// `assistant-edit` message projection). The transcript is rendered from the
		// session log, so the original text above this row never changes — hence the
		// separate "Deleted"/"Edited" badges, which read this plugin's own records.
		//
		// The owner props are `{turn, seq, openFile}`: `turn` is a TurnLocation (the
		// number is `turn.turn`, `TurnTailNodeView.tsx:43-48`) and `seq` is the closing
		// assistant message's event seq, which is exactly the seq `/edit-assistant`
		// addresses.

		// --- styles for the two sections appended here. They deliberately do not
		// touch the core sheet: each appended section installs its own idempotent
		// <style> tag (same `data-plugin-css` key the core uses).
		const ACTIONS_CSS_ID = NS + "/turn-actions.css";
		const ACTIONS_CSS_TEXT = [
			// The wrapper only stacks the optional timeline below the action row; the
			// row itself reuses `.dnsk-turn` (shipped MessageIconActions metrics).
			".dnsk-turnStack{display:flex;flex-direction:column;align-items:flex-start}",
			// Quiet records badge: 28px tall to sit on the icon row's baseline.
			".dnsk-badge{display:inline-flex;align-items:center;height:28px;padding:0 6px;border:0.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;white-space:nowrap}",
			".dnsk-toggle{height:28px;padding:0 6px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:12px;line-height:18px;cursor:pointer}",
			".dnsk-toggle:focus-visible{outline-offset:-2px}",
			"@media (hover:hover){.dnsk-toggle:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}}",
			".dnsk-timeline{box-sizing:border-box;display:flex;flex-direction:column;gap:10px;margin-top:2px;padding:8px 0 2px 10px;border-left:2px solid var(--dsw-alias-border-l2)}",
			".dnsk-version{display:flex;flex-direction:column;gap:2px;max-width:min(560px,100%)}",
			".dnsk-versionHead{display:flex;align-items:baseline;gap:6px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}",
			".dnsk-versionLabel{font-weight:500}",
			".dnsk-versionText{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;overflow-wrap:anywhere}",
			// One-line workspace picker at the shipped button height.
			".dnsk-select{box-sizing:border-box;width:100%;height:34px;padding:0 8px;border:0.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-button-elevated-fill);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px}",
			".dnsk-select:focus-visible{outline:none;border-color:var(--dsw-alias-state-business-primary)}"
		].join("");

		/**
		 * Install the appended sections' stylesheet once.
		 */
		function ensureActionsCss() {
			if (typeof document === "undefined") return;
			if (document.querySelector("style[data-plugin-css=" + JSON.stringify(ACTIONS_CSS_ID) + "]") !== null) return;
			const tag = document.createElement("style");
			tag.dataset.plugin = NS;
			tag.dataset.pluginCss = ACTIONS_CSS_ID;
			tag.textContent = ACTIONS_CSS_TEXT;
			document.head.appendChild(tag);
		}

		ensureActionsCss();

		/**
		 * Find the assistant row whose durable message is `seq`.
		 * @param snapshot - Chat snapshot.
		 * @param seq - closing assistant message seq from the turn-tail owner props.
		 * @returns the `assistant-step` row, or undefined.
		 */
		function findClosingAssistant(snapshot, seq) {
			if (snapshot === null || snapshot === undefined || typeof seq !== "number") return undefined;
			const nodes = snapshot.nodes;
			if (nodes === null || nodes === undefined || typeof nodes.values !== "function") return undefined;
			for (const node of nodes.values()) {
				if (node?.kind !== "assistant-step") continue;
				if (node.data?.finalNode?.seq === seq) return node;
			}
			return undefined;
		}

		/**
		 * Join the text blocks of one assistant message; tool-call blocks are not
		 * text and never enter the editable string.
		 * @param blocks - assistant content blocks.
		 * @returns the text, newline separated.
		 */
		function assistantBlocksText(blocks) {
			const parts = [];
			for (const block of Array.isArray(blocks) ? blocks : []) {
				if (block?.kind === "text" && typeof block.text === "string") parts.push(block.text);
			}
			return parts.join("\n");
		}

		/**
		 * Whether an assistant message carries a tool-call block. The host keeps those
		 * blocks in place when it replaces the reply's text (`replaceAssistantText`).
		 * @param blocks - assistant content blocks.
		 * @returns true when at least one tool call is present.
		 */
		function hasToolCalls(blocks) {
			for (const block of Array.isArray(blocks) ? blocks : []) {
				if (block?.kind === "tool-call") return true;
			}
			return false;
		}

		/**
		 * Locale-aware timestamp for the edit timeline. A formatted date is not a
		 * translatable sentence, so it stays outside the dictionaries.
		 * @param time - epoch milliseconds recorded by the host.
		 * @returns the formatted time, or an empty string.
		 */
		function formatWhen(time) {
			if (typeof time !== "number" || !Number.isFinite(time)) return "";
			try {
				return new Date(time).toLocaleString();
			} catch {
				return "";
			}
		}

		/**
		 * Group this turn's edited replies into "current text + earlier versions".
		 * `edits` holds the last record per seq, `editHistory` the whole log
		 * (`lib/turns.js` `readRecords`), so the versions of one seq are the history
		 * entries older than its edit record, newest first.
		 * @param records - one session's `/records` value.
		 * @param turn - resolved turn number.
		 * @returns `[{seq, current, previous}]`, oldest seq first.
		 */
		function editedVersions(records, turn) {
			const groups = [];
			const edits = Array.isArray(records?.edits) ? records.edits : [];
			const history = Array.isArray(records?.editHistory) ? records.editHistory : [];
			for (const edit of edits) {
				if (edit?.turn !== turn || typeof edit.seq !== "number") continue;
				const previous = history
					.filter(entry => entry?.seq === edit.seq
						&& typeof entry.time === "number" && Number.isFinite(entry.time)
						&& (typeof edit.time !== "number" || entry.time < edit.time))
					.sort((left, right) => right.time - left.time);
				groups.push({ seq: edit.seq, current: edit, previous });
			}
			groups.sort((left, right) => left.seq - right.seq);
			return groups;
		}

		/**
		 * Map one failed `/delete-turn` answer to the dialog's error line. The host
		 * codes are the contract (`lib/index.js` `TURN_DELETE_REFUSALS`).
		 * @param result - failed {@link call} result.
		 * @param t - locale seat.
		 * @returns the line to show.
		 */
		function turnDeleteFailureText(result, t) {
			const code = K.failureCode(result);
			if (result?.status === 409 || code === "session_running") return K.label(t, "user.edit.running");
			if (code === "already_deleted") return K.label(t, "turn.deleted.badge");
			if (code === "unbalanced") return K.label(t, "turn.delete.unbalanced");
			if (code === "turn_not_found") return K.label(t, "turn.delete.notFound");
			if (code === "session_not_live") return K.label(t, "common.sessionNotLive");
			return K.label(t, "turn.delete.failed");
		}

		/**
		 * Map one failed `/edit-assistant` answer to the dialog's error line.
		 * @param result - failed {@link call} result.
		 * @param t - locale seat.
		 * @returns the line to show.
		 */
		function assistantEditFailureText(result, t) {
			const code = K.failureCode(result);
			if (result?.status === 409 || code === "session_running") return K.label(t, "user.edit.running");
			if (code === "not_assistant_message") return K.label(t, "assistant.edit.notCurrent");
			if (code === "session_not_live") return K.label(t, "common.sessionNotLive");
			return K.label(t, "assistant.edit.failed");
		}

		/**
		 * One recorded version line inside the edit timeline.
		 * @param props - the already-localized label, the text, its time.
		 */
		function EditVersion({ label: text, body, time }) {
			return React.createElement("div", { className: cls("version") },
				React.createElement("div", { className: cls("versionHead") },
					React.createElement("span", { className: cls("versionLabel") }, text),
					React.createElement("span", {}, formatWhen(time))
				),
				React.createElement("div", { className: cls("versionText") }, typeof body === "string" ? body : "")
			);
		}

		/**
		 * Register the turn-action row: the one `conversation.chat.turnTail` seat.
		 * The "Edit" action of the sent message is not here: it sits under the
		 * user's own bubble (previous section).
		 * @param ctx - client plugin context.
		 */
		function turnActionsSection(ctx) {
			/**
			 * Confirm `/delete-turn`. The body says what survives: the transcript.
			 * @param props - session, turn number, locale seat and host close.
			 */
			function TurnDeleteDialog({ sessionId, turn, t, close }) {
				const [busy, setBusy] = React.useState(false);
				const [error, setError] = React.useState(null);
				const mounted = React.useRef(true);
				React.useEffect(() => () => { mounted.current = false; }, []);

				const confirm = () => {
					setBusy(true);
					setError(null);
					void K.call("/delete-turn", { sessionId, turn }).then((result) => {
						if (!mounted.current) return;
						if (!K.ok(result)) {
							setBusy(false);
							setError(turnDeleteFailureText(result, t));
							// "already deleted" means the record is on the host: read it so
							// the badge appears instead of the action staying blind.
							if (K.failureCode(result) === "already_deleted") void K.records.load(sessionId);
							return;
						}
						close();
						void K.records.load(sessionId);
					}).catch((reason) => {
						console.error("dsh-next-session-kit: delete turn failed", reason);
						if (!mounted.current) return;
						setBusy(false);
						setError(K.label(t, "turn.delete.failed"));
					});
				};

				return React.createElement(K.Dialog, {
					id: "turn-delete:" + String(sessionId) + ":" + String(turn),
					title: K.label(t, "turn.delete.title"),
					body: K.label(t, "turn.delete.body"),
					busy,
					// The one "Deleting…" line this bundle owns; the same word covers a
					// whole session and a single turn.
					status: busy ? K.label(t, "session.delete.busy") : null,
					error,
					onClose: close,
					actions: [
						{ label: K.label(t, "common.cancel"), onClick: () => { if (!busy) close(); } },
						{ label: K.label(t, "turn.delete.confirm"), danger: true, onClick: confirm }
					]
				});
			}

			/**
			 * Edit the FINAL assistant message of the turn (`seq` is that message's
			 * event seq). Prefill: the latest recorded edit, else the message's text.
			 * @param props - session, seq, original text, whether tool calls are kept,
			 * locale seat and host close.
			 */
			function EditReplyDialog({ sessionId, seq, original, toolCalls, t, close }) {
				const [value, setValue] = React.useState(original);
				const [busy, setBusy] = React.useState(false);
				const [error, setError] = React.useState(null);
				const mounted = React.useRef(true);
				React.useEffect(() => () => { mounted.current = false; }, []);

				const saveable = value.trim().length > 0 && !busy;

				const submit = () => {
					if (!saveable) return;
					setBusy(true);
					setError(null);
					void K.call("/edit-assistant", { sessionId, seq, text: value }).then((result) => {
						if (!mounted.current) return;
						if (!K.ok(result)) {
							setBusy(false);
							setError(assistantEditFailureText(result, t));
							return;
						}
						close();
						void K.records.load(sessionId);
					}).catch((reason) => {
						console.error("dsh-next-session-kit: edit assistant reply failed", reason);
						if (!mounted.current) return;
						setBusy(false);
						setError(K.label(t, "assistant.edit.failed"));
					});
				};

				// Tool-call blocks survive the edit, so the hint says so only when the
				// reply actually carries one.
				const hint = toolCalls
					? K.label(t, "assistant.edit.hint") + " " + K.label(t, "assistant.edit.keepsToolCalls")
					: K.label(t, "assistant.edit.hint");

				return React.createElement(K.Dialog, {
					id: "reply-edit:" + String(sessionId) + ":" + String(seq),
					title: K.label(t, "assistant.edit.title"),
					hint,
					busy,
					error,
					onClose: close,
					actions: [
						{ label: K.label(t, "common.cancel"), onClick: () => { if (!busy) close(); } },
						{ label: K.label(t, "assistant.edit.save"), primary: true, disabled: !saveable, onClick: submit }
					],
					children: React.createElement("textarea", {
						className: cls("field"),
						"data-autofocus": "true",
						"aria-label": K.label(t, "assistant.edit.title"),
						value,
						rows: 8,
						disabled: busy,
						onChange: (event) => { setValue(event.target.value); }
					})
				});
			}

			/**
			 * The turn-tail entry: one row of actions plus the records badges and the
			 * collapsed edit timeline. Records are optional — a failed `/records` read
			 * leaves the row without badges instead of throwing.
			 * @param props - owner share (turn, seq, openFile), session props and locale.
			 */
			function TurnActionsRow({ turn, seq, t, sessionId, useChat, useSession }) {
				const turnNumber = turnNumberOf(turn);
				const records = K.useRecords(sessionId);
				const running = useSession(snapshot => snapshot.running === true);
				const lastTurn = useChat(snapshot => snapshot.timeline?.turnOrder?.at(-1));
				const closing = useChat(snapshot => findClosingAssistant(snapshot, seq));
				const [timelineOpen, setTimelineOpen] = React.useState(false);
				if (turnNumber === undefined) return null;
				// The same refusal the edit-user action uses: the session is producing
				// output for this very turn, so the log cannot be cut behind it.
				const blocked = running === true && (lastTurn === undefined || lastTurn === turnNumber);
				const versions = editedVersions(records, turnNumber);
				const deleted = (Array.isArray(records.deletedTurns) ? records.deletedTurns : [])
					.some(entry => entry?.turn === turnNumber);
				const blocks = closing?.data?.blocks;
				const record = (Array.isArray(records.edits) ? records.edits : []).find(entry => entry?.seq === seq);
				const replyText = typeof record?.text === "string" ? record.text : assistantBlocksText(blocks);
				const replyEditable = closing !== undefined && typeof seq === "number" && replyText.trim().length > 0;

				const refuse = () => { K.notice(K.label(t, "user.edit.running")); };

				const openDelete = () => {
					if (blocked) { refuse(); return; }
					K.dialogs.open({
						key: "turn-delete:" + String(sessionId) + ":" + String(turnNumber),
						component: TurnDeleteDialog,
						props: { sessionId, turn: turnNumber }
					});
				};

				const openReplyEdit = () => {
					if (blocked) { refuse(); return; }
					K.dialogs.open({
						key: "reply-edit:" + String(sessionId) + ":" + String(seq),
						component: EditReplyDialog,
						props: { sessionId, seq, original: replyText, toolCalls: hasToolCalls(blocks) }
					});
				};

				const timeline = timelineOpen && versions.length > 0
					? React.createElement("div", { className: cls("timeline") },
						versions.map(group => React.createElement("div", { key: "v" + String(group.seq), className: cls("version") },
							React.createElement(EditVersion, {
								key: "current",
								label: K.label(t, "assistant.edited.current"),
								body: group.current?.text,
								time: group.current?.time
							}),
							group.previous.map(version => React.createElement(EditVersion, {
								key: "p" + String(version.time),
								label: K.label(t, "assistant.edited.previous"),
								body: version.text,
								time: version.time
							})),
							group.previous.length === 0
								? React.createElement("div", { className: cls("versionText") }, K.label(t, "assistant.edited.empty"))
								: null
						))
					)
					: null;

				return React.createElement("div", { className: cls("turnStack") },
					React.createElement("div", { className: cls("turn") },
						// (2) remove the turn from the model context.
						React.createElement(K.IconButton, {
							label: K.label(t, "turn.delete.action"),
							glyph: React.createElement(TrashGlyph, { size: 17 }),
							onClick: openDelete
						}),
						// (4) edit the turn's final assistant message.
						replyEditable
							? React.createElement(K.IconButton, {
								label: K.label(t, "assistant.edit.action"),
								glyph: React.createElement(PencilGlyph, { size: 17 }),
								onClick: openReplyEdit
							})
							: null,
						// (3) the turn is gone from the model context.
						deleted
							? React.createElement("span", {
								key: "deleted",
								className: cls("badge"),
								title: K.label(t, "turn.delete.body")
							}, K.label(t, "turn.deleted.badge"))
							: null,
						// (5) this turn carries recorded reply edits.
						versions.length > 0
							? React.createElement("span", {
								key: "edited",
								className: cls("badge"),
								title: K.label(t, "assistant.edit.hint")
							}, K.label(t, "assistant.edited.badge"))
							: null,
						versions.length > 0
							? React.createElement("button", {
								key: "timeline",
								type: "button",
								className: cls("toggle"),
								"aria-expanded": timelineOpen ? "true" : "false",
								onClick: () => { setTimelineOpen(open => !open); }
							}, K.label(t, "assistant.edited.timeline"))
							: null
					),
					timeline
				);
			}

			ctx.effect(() => ctx.slots.inject("conversation.chat.turnTail", () => ctx.slots.register({
				name: "conversation.chat.turnTail",
				id: NS + ".turn-actions",
				order: 100,
				locale: NS
			}, TurnActionsRow)), NS + ": turn tail actions");
		}

		// =====================================================================
		// ===== SECTION: move session =====
		// =====================================================================
		//
		// Structured context-menu item for a non-archived session (`target: 'session'`,
		// mirroring the shipped `session.archive` item at order 600 in
		// `dsh-client-ui-workspace/src/client/session-actions/context-menus.tsx`). The
		// item opens a dialog; the move itself is the host's `/move` route, which
		// copies the session into the target workspace and purges the original, so the
		// id changes and the GUI must open the new one.
		//
		// `MenuContribution` carries no locale field: the label is resolved when the
		// menu opens, so it is built from the namespace-bound translate function.

		/** The shipped menu copy of one workspace row, for the dialog's options. */
		function workspaceOptionLabel(item) {
			const title = typeof item?.title === "string" ? item.title : "";
			const path = typeof item?.path === "string" ? item.path : "";
			if (title.length === 0) return path;
			if (path.length === 0 || path === title) return title;
			return title + " — " + path;
		}

		/**
		 * Normalise a workspace path for comparison. Windows paths fold case (their
		 * filesystem does); POSIX paths must not, or two real directories would look
		 * identical.
		 * @param value - host path.
		 * @returns the comparable form, or undefined.
		 */
		function normalizePath(value) {
			if (typeof value !== "string" || value.trim().length === 0) return undefined;
			const unified = value.trim().replace(/\\/g, "/").replace(/\/+$/, "");
			return /^[a-zA-Z]:\//.test(unified) ? unified.toLowerCase() : unified;
		}

		/**
		 * Map one failed `/move` answer to the dialog's error line.
		 * @param result - failed {@link call} result.
		 * @param t - locale seat.
		 * @returns the line to show.
		 */
		function moveFailureText(result, t) {
			const code = K.failureCode(result);
			if (result?.status === 409 || code === "session_running") return K.label(t, "user.edit.running");
			if (code === "same_workspace") return K.label(t, "move.sameWorkspace");
			if (code === "target_not_found") return K.label(t, "move.targetNotFound");
			return K.label(t, "move.failed");
		}

		/**
		 * Register the "Move to workspace…" menu item and its dialog.
		 * @param ctx - client plugin context.
		 */
		function moveSessionSection(ctx) {
			// Stable bound translate function (`LocaleRuntime.bind`): labels read the
			// active locale at menu-open time, which the render seat cannot provide here.
			const bound = ctx.locale !== undefined && ctx.locale !== null && typeof ctx.locale.bind === "function"
				? ctx.locale.bind(NS)
				: undefined;

			/** UI workspace service, resolved the same way as in the edit flow. */
			const uiWorkspaceOf = () => serviceOf(ctx, "uiWorkspace");

			/** Current workspace path of one session, from the session list snapshot. */
			const cwdOf = (sessionId) => ctx.sessions?.list?.getSnapshot?.()?.byId?.[sessionId]?.cwd;

			/** Non-archived sessions only: an archived row has no live target surface. */
			const isArchived = (sessionId) =>
				(ctx.workspaces?.list?.getSnapshot?.()?.archivedSessionIds ?? []).includes(sessionId);

			/**
			 * Choose the target workspace and confirm the move.
			 * @param props - session identity, display title, locale seat and host close.
			 */
			function MoveSessionDialog({ sessionId, displayTitle, t, close }) {
				const workspaces = K.useSnapshot(
					ctx.workspaces?.list,
					() => (ctx.workspaces?.list?.getSnapshot?.()?.items ?? []),
					[]
				);
				const currentCwd = K.useSnapshot(
					ctx.sessions?.list,
					() => cwdOf(sessionId),
					[sessionId]
				);
				const [target, setTarget] = React.useState("");
				const [busy, setBusy] = React.useState(false);
				const [error, setError] = React.useState(null);
				const mounted = React.useRef(true);
				React.useEffect(() => () => { mounted.current = false; }, []);

				const current = normalizePath(currentCwd);
				// The session's own workspace is not a target: moving there would recreate
				// the session for nothing.
				const options = (Array.isArray(workspaces) ? workspaces : [])
					.filter(item => typeof item?.workspaceId === "string" && item.workspaceId.length > 0)
					.filter(item => normalizePath(item.path) !== current);
				const selected = options.find(item => item.workspaceId === target);
				const sameWorkspace = selected !== undefined && normalizePath(selected.path) === current;

				const confirm = () => {
					if (busy || selected === undefined || sameWorkspace) return;
					setBusy(true);
					setError(null);
					void K.call("/move", { sessionId, targetWorkspaceId: selected.workspaceId }).then((result) => {
						if (!mounted.current) return;
						if (!K.ok(result)) {
							setBusy(false);
							setError(moveFailureText(result, t));
							return;
						}
						const newSessionId = typeof result.json?.newSessionId === "string" ? result.json.newSessionId : undefined;
						close();
						const workspace = uiWorkspaceOf();
						if (newSessionId !== undefined && workspace !== undefined && workspace !== null
							&& typeof workspace.openSession === "function") {
							workspace.openSession(newSessionId);
						}
						K.notice(K.label(t, "move.done"));
					}).catch((reason) => {
						console.error("dsh-next-session-kit: move failed", reason);
						if (!mounted.current) return;
						setBusy(false);
						setError(K.label(t, "move.failed"));
					});
				};

				return React.createElement(K.Dialog, {
					id: "move:" + String(sessionId),
					title: K.label(t, "move.title"),
					body: K.format(K.label(t, "move.body"), { title: displayTitle ?? sessionId }),
					hint: sameWorkspace ? K.label(t, "move.sameWorkspace") : null,
					busy,
					status: busy ? K.label(t, "move.busy") : null,
					error,
					onClose: close,
					actions: [
						{ label: K.label(t, "common.cancel"), onClick: () => { if (!busy) close(); } },
						{
							label: K.label(t, "move.confirm"),
							primary: true,
							disabled: selected === undefined || sameWorkspace,
							onClick: confirm
						}
					],
					children: options.length === 0
						? React.createElement("p", { className: cls("hint") }, K.label(t, "move.sameWorkspace"))
						: React.createElement("select", {
							className: cls("select"),
							"aria-label": K.label(t, "move.target"),
							"data-autofocus": "true",
							value: target,
							disabled: busy,
							onChange: (event) => { setTarget(event.target.value); }
						}, [
							React.createElement("option", { key: "", value: "" }, K.label(t, "move.target")),
							...options.map(item => React.createElement("option", {
								key: item.workspaceId,
								value: item.workspaceId
							}, workspaceOptionLabel(item)))
						])
				});
			}

			ctx.effect(() => ctx.contextMenus.register({
				id: "dsh-next-session-kit.move",
				target: "session",
				order: 650,
				observe: () => [ctx.workspaces.list, ctx.sessions.list],
				resolve: (target) => {
					const sessionId = target?.sessionId;
					if (typeof sessionId !== "string" || sessionId.length === 0) return [];
					if (isArchived(sessionId)) return [];
					return [{
						id: "move",
						label: K.label(bound, "move.action"),
						// Mirrors the shipped `session.archive` item (order 600): the same
						// after-content group keeps Move directly below Archive.
						afterContent: true,
						run: () => {
							K.dialogs.open({
								key: "move:" + sessionId,
								component: MoveSessionDialog,
								props: { sessionId, displayTitle: target.displayTitle }
							});
						}
					}];
				}
			}), NS + ": move session menu");
		}

		// ===== SECTION: outgoing queue =====
		//
		// A send-while-thinking queue above the composer: the user keeps typing and
		// sending while the assistant works; each message is held here instead of
		// being submitted, and the head is submitted automatically when the current
		// turn ends. Each session has its own queue and its own length (1..50).
		//
		// The strip sits in `conversation.input.dock` (list, session scope), the
		// same seat DSH's own todo panel and built-in QueueDock use, so it renders
		// full-width above the composer card.
		//
		// DSH already queues a composer send that arrives mid-turn (steering) and
		// answers it after the current turn; this queue is the configurable,
		// visible version of that idea, with a per-session cap.

		/** localStorage key for one session's queue and length. */
		const queueKey = (sessionId) => "dsh-next-session-kit:queue:" + sessionId

		/** Read one session's persisted queue. */
		function loadQueue(sessionId) {
			try {
				const raw = globalThis.localStorage?.getItem(queueKey(sessionId))
				if (raw === undefined || raw === null) return { items: [], length: 10 }
				const parsed = JSON.parse(raw)
				const items = Array.isArray(parsed?.items) ? parsed.items.filter((text) => typeof text === "string") : []
				const length = typeof parsed?.length === "number" && Number.isInteger(parsed.length) ? Math.min(50, Math.max(1, parsed.length)) : 10
				return { items, length }
			} catch {
				return { items: [], length: 10 }
			}
		}

		/** Persist one session's queue and length. */
		function saveQueue(sessionId, queue) {
			try {
				globalThis.localStorage?.setItem(queueKey(sessionId), JSON.stringify(queue))
			} catch {
			// Storage unavailable: the queue stays in memory for this page only.
			}
		}

		/** Wait until a session has a live binding whose history is open. */
		async function waitForLiveBinding(sessions, sessionId, timeoutMs) {
			const deadline = Date.now() + timeoutMs
			while (Date.now() < deadline) {
			const binding = sessions.binding(sessionId)
				if (binding !== undefined && binding !== null) {
					const snapshot = binding.session.getSnapshot()
					if (snapshot?.openState === "open") return binding
				}
				await sleep(BINDING_POLL_MS)
			}
			return undefined
		}

		/**
		 * Submit one text as the next turn of one session.
		 * @param ctx - client plugin context.
		 * @param sessionId - target session.
		 * @param text - the message text.
		 * @returns true when the host accepted it.
		 */
		async function submitText(ctx, sessionId, text) {
			const sessions = ctx.sessions
			if (sessions === undefined || sessions === null) return false
			const binding = await waitForLiveBinding(sessions, sessionId, BINDING_TIMEOUT_MS)
			if (binding === undefined) return false
			try {
				const result = await binding.session.prompt([{ type: "text", text }], "queue")
				return result !== null && result !== undefined && result.ok === true
			} catch {
				return false
			}
		}

		/**
		 * The outgoing-queue strip: rows, the add row, the length setting, and the
		 * automatic drain when the session goes idle.
		 * @param props - session identity, the running-state hook, locale seat.
		 */
		function QueueStrip({ sessionId, useSession, t }) {
			const initial = React.useMemo(() => loadQueue(sessionId), [sessionId])
			const [items, setItems] = React.useState(initial.items)
			const [length, setLength] = React.useState(initial.length)
			const [text, setText] = React.useState("")
			const [busy, setBusy] = React.useState(false)
			const draining = React.useRef(false)
			const running = useSession((snapshot) => snapshot.running === true)
			const mounted = React.useRef(true)
			React.useEffect(() => () => { mounted.current = false }, [])

			React.useEffect(() => {
				if (running || items.length === 0 || draining.current) return undefined
				draining.current = true
				const head = items[0]
				setItems((current) => current.slice(1))
				saveQueue(sessionId, { items: items.slice(1), length })
				setBusy(true)
				void submitText(ctx, sessionId, head).then((accepted) => {
					if (!mounted.current) return
					setBusy(false)
					if (!accepted) {
					// Back at the head: the next idle tick retries.
						setItems((current) => [head, ...current])
						saveQueue(sessionId, { items: [head, ...items.slice(1)], length })
						K.notice(K.label(t, "queue.drainFailed"))
					}
					draining.current = false
				})
				return undefined
			}, [running, items, sessionId])

			const persist = (nextItems, nextLength) => {
				setItems(nextItems)
				setLength(nextLength)
				saveQueue(sessionId, { items: nextItems, length: nextLength })
			}

			const add = () => {
				const value = text.trim()
				if (value.length === 0 || busy) return
				setText("")
				if (!running) {
					// Idle: leftovers drain first, then this message starts a turn.
					void (async () => {
						while (!running && items.length > 0) {
							const head = items[0]
							persist(items.slice(1), length)
							if (!(await submitText(ctx, sessionId, head))) {
								persist([head, ...items.slice(1)], length)
								K.notice(K.label(t, "queue.drainFailed"))
								return
							}
							await sleep(BINDING_POLL_MS * 5)
						}
						setBusy(true)
						const accepted = await submitText(ctx, sessionId, value)
						setBusy(false)
						if (!accepted) K.notice(K.label(t, "queue.drainFailed"))
					})()
					return
				}
				if (items.length >= length) {
					K.notice(K.format(K.label(t, "queue.full"), { n: String(length) }))
					return
				}
				persist([...items, value], length)
			}

			const removeAt = (index) => {
				const next = items.slice()
				next.splice(index, 1)
				persist(next, length)
			}

			const clear = () => { persist([], length) }

			const changeLength = (event) => {
				const parsed = Number(event.target.value)
				if (!Number.isInteger(parsed)) return
				persist(items, Math.min(50, Math.max(1, parsed)))
			}

			return React.createElement("div", { className: cls("queue") },
				React.createElement("div", { className: cls("queueHeader") },
					React.createElement("span", null, K.label(t, "queue.title")),
					React.createElement("span", { className: cls("queueCount") },
						K.label(t, "queue.count").replace("{n}", String(items.length)).replace("{max}", String(length))
				),
				),
				items.length > 0
					? React.createElement("div", { className: cls("queueRows") },
						items.map((item, index) => React.createElement("div", { key: index, className: cls("queueRow") },
							React.createElement("span", { className: cls("queueText"), title: item }, item),
							React.createElement("button", {
								type: "button",
								className: cls("queueRemove"),
								title: K.label(t, "queue.remove"),
								"aria-label": K.label(t, "queue.remove"),
								onClick: () => { removeAt(index) }
							}, "ￗ")
						)))
					: null,
				React.createElement("div", { className: cls("queueAdd") },
					React.createElement("textarea", {
							className: cls("field"),
							placeholder: K.label(t, "queue.placeholder"),
							"aria-label": K.label(t, "queue.placeholder"),
							value: text,
							rows: 1,
							disabled: busy,
							onChange: (event) => { setText(event.target.value) }
						}),
					React.createElement("button", {
							type: "button",
							className: cls("button") + " " + cls("primary"),
							disabled: busy || text.trim().length === 0,
							onClick: add
						}, K.label(t, "queue.send"))
				),
				React.createElement("div", { className: cls("queueFooter") },
					React.createElement("label", { htmlFor: "dnsk-queue-length-" + sessionId },
						K.label(t, "queue.lengthLabel")
					),
					React.createElement("input", {
						id: "dnsk-queue-length-" + sessionId,
						type: "number",
						min: "1",
						max: "50",
						step: "1",
						value: String(length),
						onChange: changeLength
					}),
					items.length > 0
						? React.createElement("button", {
							type: "button",
							className: cls("button"),
							onClick: clear
						}, K.label(t, "queue.clear"))
						: null
				),
				busy
					? React.createElement("div", { className: cls("status"), role: "status" }, K.label(t, "queue.sending"))
					: null
			)
		}

		/**
		 * Register the outgoing-queue strip above the composer.
		 * @param ctx - client plugin context.
		 */
		function queueSection(ctx) {
			ctx.effect(() => ctx.slots.inject("conversation.input.dock", () => ctx.slots.register({
				name: "conversation.input.dock",
				id: NS + ".queue",
				order: 50,
				locale: NS
			}, QueueStrip)), NS + ": outgoing queue strip");
		}

		// --- locale contributions: Korean is not a built-in UI language, so it is
		// contributed to the catalog first (guarded: a second addLanguage throws),
		// then every dictionary is registered on its own effect so each keeps its
		// own disposer.
		function localeSection(ctx) {
			ctx.effect(() => {
				const snapshot = typeof ctx.locale.getLocale === "function" ? ctx.locale.getLocale() : undefined;
				const known = (snapshot?.locales ?? []).some(locale => String(locale.id).toLowerCase() === "ko");
				if (known) return () => { };
				return ctx.locale.addLanguage({ id: "ko", label: "한국어", fallback: "en" });
			}, NS + ": korean language");

			// One effect per dictionary: `register` throws on a duplicate ns+locale,
			// so each language keeps its own disposer and one failure cannot leak the
			// registrations that already succeeded.
			for (const code of ["en", "zh", "ja", "ko"]) {
				ctx.effect(() => ctx.locale.register(NS, code, DICTS[code]), NS + ": " + code + " dictionary");
			}
		}

		/** Plugin body: shared chrome, then one section per feature. */
		function apply(ctx) {
			localeSection(ctx);
			K.registerChrome(ctx);
			sessionDeleteSection(ctx);
			// The edit section registers the user row that carries "Edit" under the
			// user's own bubble; the turn-actions row keeps the turn-level actions.
			editUserMessageSection(ctx);
			turnActionsSection(ctx);
			moveSessionSection(ctx);
			queueSection(ctx);
		}

		module.exports = {
			name: NS,
			inject: ["slots", "locale", "workspaces", "sessions", "uiWorkspace", "contextMenus"],
			apply
		};
		return module.exports;
	}
});
