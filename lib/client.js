// dsh-next-session-kit — browser half (client bundle).
//
// Contributes one hover button to the sidebar's session rows (ARCHIVED rows
// only) and one modal dialog to the frame-wide overlay layer. The dialog posts
// to the host route this package's node half owns; the host purges the data and
// broadcasts `api-session/removed`, which is what removes the row. This bundle
// never refreshes the session list (a refresh folds the still-resident
// in-memory session back in).
//
// Only `react` is required: the trash glyph is inlined artwork and the dialog
// is hand-built from the shipped Modal's measurements with `--dsw-alias-*`
// theme tokens (importing `dsh-client-ui-primitives` would fail activation).
window.__ModuleLoader__.load({
	id: "dsh-next-session-kit",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		var React = require("react");

		/** Locale namespace shared by every dictionary and slot seat here. */
		const NS = "dsh-next-session-kit";

		/** Same-origin route owned by this package's host half. */
		const ROUTE = "/_dsh/dsh-next-session-kit/delete";

		// --- styles: shipped `Rows.module.css` `.iconButton` metrics for the row
		// entry (24px box, -4px margins, xs radius), and the shipped Modal recipe
		// for the dialog (fixed viewport layer, mask token + blur, l2 card).
		const CSS_ID = "dsh-next-session-kit/client.css";
		if (typeof document !== "undefined" && document.querySelector("style[data-plugin-css=" + JSON.stringify(CSS_ID) + "]") === null) {
			const tag = document.createElement("style");
			tag.dataset.plugin = NS;
			tag.dataset.pluginCss = CSS_ID;
			tag.textContent = [
				".dnsk-action{flex:none;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;margin:-4px;padding:0;border:none;border-radius:var(--dsw-radius-xs);background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer}",
				".dnsk-action:focus-visible{outline-offset:-2px}",
				"@media (hover:hover){.dnsk-action:hover{color:var(--dsw-alias-state-error-primary)}}",
				".dnsk-overlay{position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;padding:24px}",
				".dnsk-mask{position:absolute;inset:0;background:var(--dsw-alias-bg-mask-1);backdrop-filter:var(--dsw-mask-blur)}",
				".dnsk-card{position:relative;z-index:1;display:flex;flex-direction:column;gap:8px;box-sizing:border-box;width:min(420px,100%);padding:20px;border-radius:var(--dsw-radius-panel);background:var(--dsw-alias-bg-layer-2);box-shadow:var(--dsw-elevation-prominent)}",
				".dnsk-title{margin:0;font-size:16px;line-height:24px;font-weight:500;color:var(--dsw-alias-label-primary)}",
				".dnsk-body{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}",
				".dnsk-status{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}",
				".dnsk-error{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}",
				".dnsk-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:8px}",
				".dnsk-button{box-sizing:border-box;min-width:72px;height:34px;padding:0 14px;border:0.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;cursor:pointer}",
				".dnsk-button:disabled{opacity:.5;cursor:default}",
				"@media (hover:hover){.dnsk-button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}",
				".dnsk-danger{color:var(--dsw-alias-state-error-primary)}",
				"@media (hover:hover){.dnsk-danger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger)}}"
			].join("");
			document.head.appendChild(tag);
		}

		// --- dictionaries: en/zh are the required baselines; ja and ko ride the
		// same keys so the dialog is fully translated in every supported UI
		// language (Korean is registered as a new selectable language below).
		const DICTS = {
			en: {
				"action.delete": "Delete session",
				"confirm.title": "Delete session",
				"confirm.body": "This permanently deletes \"{title}\" and its local data and cache. This cannot be undone.",
				"confirm.cancel": "Cancel",
				"confirm.delete": "Delete",
				"error.running": "This session is still running. Stop it first.",
				"error.notFound": "This session no longer exists.",
				"error.generic": "Could not delete the session.",
				"status.deleting": "Deleting…"
			},
			zh: {
				"action.delete": "删除会话",
				"confirm.title": "删除会话",
				"confirm.body": "将永久删除会话「{title}」及其本地数据和缓存，此操作不可撤销。",
				"confirm.cancel": "取消",
				"confirm.delete": "删除",
				"error.running": "该会话仍在运行，请先停止后再删除。",
				"error.notFound": "该会话已不存在。",
				"error.generic": "删除会话失败。",
				"status.deleting": "正在删除…"
			},
			ja: {
				"action.delete": "セッションを削除",
				"confirm.title": "セッションを削除",
				"confirm.body": "セッション「{title}」とそのローカルデータ、キャッシュを完全に削除します。この操作は元に戻せません。",
				"confirm.cancel": "キャンセル",
				"confirm.delete": "削除",
				"error.running": "このセッションはまだ実行中です。先に停止してください。",
				"error.notFound": "このセッションは既に存在しません。",
				"error.generic": "セッションを削除できませんでした。",
				"status.deleting": "削除中…"
			},
			ko: {
				"action.delete": "세션 삭제",
				"confirm.title": "세션 삭제",
				"confirm.body": "세션 \"{title}\"과(와) 로컬 데이터 및 캐시를 영구적으로 삭제합니다. 이 작업은 되돌릴 수 없습니다.",
				"confirm.cancel": "취소",
				"confirm.delete": "삭제",
				"error.running": "이 세션은 아직 실행 중입니다. 먼저 중지하세요.",
				"error.notFound": "이 세션은 더 이상 존재하지 않습니다.",
				"error.generic": "세션을 삭제하지 못했습니다.",
				"status.deleting": "삭제 중…"
			}
		};

		/**
		 * Trash glyph: the shipped `IconTrashOutlineRegular` artwork inlined
		 * (16px box, 1px stroke, `currentColor`) at the 14px size the row
		 * buttons use, so no icon package is required.
		 * @returns the icon element.
		 */
		function TrashGlyph() {
			const paths = [
				"M1.28149 3.88831H14.7187",
				"M5.41602 3.88833V2.47962C5.41602 2.29282 5.52492 2.11366 5.71876 1.98157C5.9126 1.84948 6.17551 1.77527 6.44964 1.77527H9.55053C9.82466 1.77527 10.0876 1.84948 10.2814 1.98157C10.4753 2.11366 10.5842 2.29282 10.5842 2.47962V3.88833",
				"M2.57349 3.88831L3.19366 13.2943C3.21937 13.5502 3.33952 13.7872 3.53065 13.9593C3.72178 14.1313 3.97016 14.2259 4.22729 14.2246H11.7728C12.0299 14.2259 12.2783 14.1313 12.4694 13.9593C12.6605 13.7872 12.7807 13.5502 12.8064 13.2943L13.4266 3.88831",
				"M6.44946 6.98926V11.1238",
				"M9.55054 6.98926V11.1238"
			];
			return React.createElement(
				"svg",
				{
					width: 14, height: 14, viewBox: "0 0 16 16", fill: "none",
					xmlns: "http://www.w3.org/2000/svg", "aria-hidden": "true", strokeWidth: 1
				},
				paths.map(d => React.createElement("path", { key: d, d, stroke: "currentColor" }))
			);
		}

		/** Dismissal-safe locale read: fall back to English copy if `t` is absent. */
		function label(t, key, fallback) {
			if (typeof t !== "function") return fallback;
			try {
				const value = t(key);
				return typeof value === "string" && value.length > 0 && value !== key ? value : fallback;
			} catch {
				return fallback;
			}
		}

		/**
		 * Subscribe to one slice of a plain `{ getSnapshot, subscribe }` source
		 * (the shape the client Workspace service publishes). The value is read
		 * from the source at render time and the subscription only bumps a
		 * revision counter, so a render never shows a stale snapshot even
		 * between the commit and the effect that subscribes.
		 * @param source - observable source; absent is treated as "no value".
		 * @param read - selector run against the current snapshot.
		 * @param deps - dependencies that should resubscribe.
		 * @returns the selected value.
		 */
		function useSourceValue(source, read, deps) {
			const [, setRevision] = React.useState(0);
			React.useEffect(() => {
				if (typeof source?.subscribe !== "function") return undefined;
				return source.subscribe(() => { setRevision(revision => revision + 1); });
				// `read` is recreated per render on purpose: only the caller's
				// deps decide when to resubscribe.
				// eslint-disable-next-line react-hooks/exhaustive-deps
			}, deps);
			return read();
		}

		/**
		 * A one-slot snapshot store: the pending delete request. It lives in
		 * `apply`, so a plugin reload starts from "no request" and the row
		 * button never talks to the dialog through DOM.
		 * @returns the store plus its writer.
		 */
		function createRequestStore() {
			let request = null;
			const listeners = new Set();
			const notify = () => { listeners.forEach(listener => listener()); };
			return {
				source: {
					getSnapshot: () => request,
					subscribe: (listener) => {
						listeners.add(listener);
						return () => { listeners.delete(listener); };
					}
				},
				open: (next) => { request = next; notify(); },
				clear: () => { if (request !== null) { request = null; notify(); } }
			};
		}

		/**
		 * POST one deletion and return the host's JSON answer.
		 * @param sessionId - session to purge.
		 * @returns the success payload.
		 * @throws an Error carrying `status` and `code` for the dialog's copy.
		 */
		async function postDelete(sessionId) {
			const response = await fetch(ROUTE, {
				method: "POST",
				credentials: "same-origin",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ sessionId })
			});
			let payload = null;
			try {
				payload = await response.json();
			} catch {
				payload = null;
			}
			if (response.ok === true && payload?.ok === true) return payload;
			const error = new Error(
				(typeof payload?.error === "string" && payload.error.length > 0 ? payload.error : "delete failed")
				+ " (HTTP " + response.status + ")"
			);
			error.status = response.status;
			error.code = payload?.error;
			throw error;
		}

		/**
		 * Turn a failed POST into the user-facing line. The host's codes are
		 * the contract: 409 while the session still runs, 404 when it is
		 * already gone, everything else is the generic line.
		 * @param error - rejection from {@link postDelete}.
		 * @param t - locale seat.
		 * @returns the line to show in the dialog's error slot.
		 */
		function failureText(error, t) {
			if (error?.status === 409 || error?.code === "session_running" || error?.code === "running") {
				return label(t, "error.running", DICTS.en["error.running"]);
			}
			if (error?.status === 404 || error?.code === "not_found") return label(t, "error.notFound", DICTS.en["error.notFound"]);
			return label(t, "error.generic", DICTS.en["error.generic"]);
		}

		/** Plugin body: dictionaries, the archived-row button, and the dialog. */
		function apply(ctx) {
			const requests = createRequestStore();

			/** Archived membership read from the client Workspace service. */
			function readArchived() {
				return ctx.workspaces?.list?.getSnapshot?.()?.archivedSessionIds ?? [];
			}

			/**
			 * True while THIS row is archived. Archived state is not part of the
			 * row's owner props: the row is derived from the Workspace service's
			 * registry-global archive set (`archivedSessionIds`), the same field
			 * the sidebar's own derivation reads, so this subscribes to that
			 * snapshot instead of scanning the DOM.
			 * @param sessionId - row's session id.
			 * @returns whether the row is archived.
			 */
			function useArchived(sessionId) {
				return useSourceValue(ctx.workspaces?.list, () => readArchived().includes(sessionId), [ctx, sessionId]);
			}

			/**
			 * Row button (order 150: right after the shipped archive entry at
			 * 100, before pin at 200). Archived-only: deleting a live session is
			 * what the host route refuses anyway, and an archived row is the one
			 * the user has already decided to put away. The row's action strip
			 * stops click propagation for us, so the row never opens.
			 * @param props - owner share (sessionId, displayTitle) and locale seat.
			 */
			function DeleteSessionRowButton({ sessionId, displayTitle, t }) {
				const archived = useArchived(sessionId);
				if (!archived) return null;
				const text = label(t, "action.delete", DICTS.en["action.delete"]);
				return React.createElement("button", {
					type: "button",
					className: "dnsk-action",
					title: text,
					"aria-label": text,
					onClick: (event) => {
						event.stopPropagation();
						requests.open({ sessionId, displayTitle: displayTitle ?? sessionId });
					}
				}, React.createElement(TrashGlyph));
			}

			/**
			 * `shell.overlay` entry: the frame-wide floating layer. It is the
			 * shipped seat for a modal surface of a plugin's own — full-viewport,
			 * above every column, outside their scroll containers, and entries
			 * opt back into pointer events. A React portal to `document.body`
			 * would escape the renderer's seat (and its HMR lifecycle) for no
			 * gain, so it is not used. Renders nothing while no request is
			 * pending; the row that raised it may unmount freely.
			 * @param props - locale seat.
			 */
			function DeleteSessionDialog({ t }) {
				const request = useSourceValue(requests.source, () => requests.source.getSnapshot(), [requests]);
				if (request === null) return null;
				return React.createElement(DeleteConfirm, { key: request.sessionId, request, t });
			}

			/** One confirmation: in-flight and error state die with the request (keyed by session). */
			function DeleteConfirm({ request, t }) {
				const [busy, setBusy] = React.useState(false);
				const [error, setError] = React.useState(null);
				const cancelRef = React.useRef(null);

				React.useEffect(() => { cancelRef.current?.focus(); }, []);
				React.useEffect(() => {
					const onKeyDown = (event) => {
						if (event.key !== "Escape") return;
						event.preventDefault();
						if (!busy) requests.clear();
					};
					document.addEventListener("keydown", onKeyDown);
					return () => { document.removeEventListener("keydown", onKeyDown); };
				}, [busy]);

				const cancel = () => { if (!busy) requests.clear(); };
				const confirm = () => {
					setBusy(true);
					setError(null);
					void postDelete(request.sessionId).then(() => {
						// No sessions.refresh(): the host emits `api-session/removed`
						// after the purge, and that broadcast is what removes the row.
						requests.clear();
					}).catch((reason) => {
						console.error("dsh-next-session-kit: delete failed", reason);
						setBusy(false);
						setError(failureText(reason, t));
					});
				};

				const titleId = NS + "-confirm-title";
				return React.createElement("div", { className: "dnsk-overlay" },
					React.createElement("div", { className: "dnsk-mask", onClick: cancel }),
					React.createElement("div", {
						className: "dnsk-card",
						role: "dialog",
						"aria-modal": "true",
						"aria-labelledby": titleId
					},
						React.createElement("h2", { id: titleId, className: "dnsk-title" },
							label(t, "confirm.title", DICTS.en["confirm.title"])),
						React.createElement("p", { className: "dnsk-body" },
							label(t, "confirm.body", DICTS.en["confirm.body"]).split("{title}").join(request.displayTitle)),
						busy === true && React.createElement("div", { className: "dnsk-status", role: "status" },
							label(t, "status.deleting", DICTS.en["status.deleting"])),
						error !== null && React.createElement("p", { className: "dnsk-error", role: "alert" }, error),
						React.createElement("div", { className: "dnsk-actions" },
							React.createElement("button", {
								ref: cancelRef, type: "button", className: "dnsk-button",
								disabled: busy, onClick: cancel
							}, label(t, "confirm.cancel", DICTS.en["confirm.cancel"])),
							React.createElement("button", {
								type: "button",
								className: "dnsk-button dnsk-danger",
								disabled: busy,
								onClick: confirm
							}, label(t, "confirm.delete", DICTS.en["confirm.delete"]))
						)
					)
				);
			}

			// Korean is not a built-in UI language: contribute it to the catalog
			// FIRST so the Korean dictionary below has a language to attach to.
			// Skip cleanly when the language already exists (a second
			// registration throws). Its fallback reaches en.
			ctx.effect(() => {
				const snapshot = typeof ctx.locale.getLocale === "function" ? ctx.locale.getLocale() : undefined;
				const known = (snapshot?.locales ?? [])
					.some(locale => String(locale.id).toLowerCase() === "ko");
				if (known) return () => { };
				return ctx.locale.addLanguage({ id: "ko", label: "한국어", fallback: "en" });
			}, "dsh-next-session-kit: korean language");

			ctx.effect(() => {
				const disposers = [
					ctx.locale.register(NS, "en", DICTS.en),
					ctx.locale.register(NS, "zh", DICTS.zh),
					ctx.locale.register(NS, "ja", DICTS.ja),
					ctx.locale.register(NS, "ko", DICTS.ko)
				];
				return () => { disposers.forEach(dispose => dispose()); };
			}, "dsh-next-session-kit: locale dictionaries");

			ctx.slots.inject("sidebar.workspaces.session.row.action", () => ctx.slots.register({
				name: "sidebar.workspaces.session.row.action",
				id: "dsh-next-session-kit.delete",
				order: 150,
				locale: NS
			}, DeleteSessionRowButton));

			ctx.slots.inject("shell.overlay", () => ctx.slots.register({
				name: "shell.overlay",
				id: "dsh-next-session-kit.confirm",
				order: 150,
				locale: NS
			}, DeleteSessionDialog));
		}

		module.exports = { name: "dsh-next-session-kit", inject: ["slots", "locale", "workspaces"], apply };
		return module.exports;
	}
});
