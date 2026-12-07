window.__ModuleLoader__.load({
	id: "dsh-harnmem",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		let react_jsx_runtime = require("react/jsx-runtime");
		// src/client/contract.ts
		/** Resolves the working directory of the most relevant session, if any. */
		function activeCwd(ctx) {
			const sessions = ctx.get("sessions");
			const byId = (sessions?.list?.getSnapshot?.() ?? sessions?.getSnapshot?.())?.byId;
			if (!byId) return void 0;
			let best;
			for (const id of Object.keys(byId)) {
				const session = byId[id];
				if (!session?.cwd) continue;
				const score = (session.running ? 0xe8d4a51000 : 0) + (session.updatedAt ?? 0);
				if (!best || score > best.score) best = {
					cwd: session.cwd,
					score
				};
			}
			return best?.cwd;
		}
		// src/client/error-boundary.tsx
		/** Message extraction for arbitrary thrown values. */
		function errorMessage(error) {
			if (error instanceof Error) return error.message || error.name;
			if (typeof error === "string") return error;
			if (error && typeof error === "object" && "message" in error) {
				const message = error.message;
				if (typeof message === "string") return message;
			}
			if (error === void 0 || error === null) return "unknown error";
			try {
				return JSON.stringify(error);
			} catch {
				return String(error);
			}
		}
		/**
		* Default fallback UI. Kept as a standalone component so tests (and hosts that
		* want a custom chrome) can render it without instantiating the boundary.
		*/
		function PanelErrorFallback({ title, message, retryLabel, onRetry }) {
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "dshh-state dshh-error-state",
				role: "alert",
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						className: "dshh-state-title",
						children: title ?? "面板渲染失败"
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						className: "dshh-error",
						children: message
					}),
					onRetry ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
						type: "button",
						className: "dshh-btn",
						onClick: onRetry,
						children: retryLabel ?? "重试"
					}) : null
				]
			});
		}
		/**
		* Error boundary around the panel body: a broken view must never take the
		* whole main slot (and with it the GUI) down.
		*/
		var PanelErrorBoundary = class extends react.Component {
			state;
			constructor(props) {
				super(props);
				this.state = { error: props.initialError ?? null };
			}
			static getDerivedStateFromError(error) {
				return { error };
			}
			componentDidCatch(error, info) {
				if (typeof console !== "undefined") console.error("[dsh-harnmem] panel render error", error, info.componentStack);
			}
			retry = () => {
				this.setState({ error: null });
			};
			render() {
				const { error } = this.state;
				if (error === null) return this.props.children;
				if (this.props.fallback) return this.props.fallback(error);
				return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(PanelErrorFallback, {
					title: this.props.title,
					message: errorMessage(error),
					retryLabel: this.props.retryLabel,
					onRetry: this.retry
				});
			}
		};
		// src/client/format.ts
		/** Small, dependency-free formatters shared by the panel views. */
		const BYTE_UNITS = [
			"B",
			"KB",
			"MB",
			"GB"
		];
		/** Human-readable byte size, e.g. `12.4 KB`. */
		function formatBytes(bytes, fractionDigits) {
			if (bytes === void 0 || bytes === null || !Number.isFinite(bytes)) return "—";
			const value = Math.max(0, bytes);
			if (value < 1024) return `${Math.round(value)} B`;
			let unit = 0;
			let scaled = value;
			while (scaled >= 1024 && unit < BYTE_UNITS.length - 1) {
				scaled /= 1024;
				unit += 1;
			}
			const digits = fractionDigits ?? (scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2);
			return `${scaled.toFixed(digits)} ${BYTE_UNITS[unit] ?? "B"}`;
		}
		/** Compact integer formatting, e.g. `1.2k`. */
		function formatCount(value) {
			if (value === void 0 || value === null || !Number.isFinite(value)) return "—";
			const rounded = Math.round(value);
			if (Math.abs(rounded) < 1e4) return String(rounded);
			if (Math.abs(rounded) < 1e6) return `${(rounded / 1e3).toFixed(1)}k`;
			return `${(rounded / 1e6).toFixed(1)}M`;
		}
		/** Localized relative time; falls back to an ISO date for old/absent stamps. */
		function relativeTime(timestamp, now, t) {
			if (!timestamp || !Number.isFinite(timestamp)) return "—";
			const delta = Math.max(0, now - timestamp);
			const minute = 6e4;
			if (delta < minute) return t("timeJustNow");
			if (delta < 60 * minute) return t("timeMinutes", { count: Math.floor(delta / minute) });
			if (delta < 1440 * minute) return t("timeHours", { count: Math.floor(delta / (60 * minute)) });
			if (delta < 43200 * minute) return t("timeDays", { count: Math.floor(delta / (1440 * minute)) });
			const date = new Date(timestamp);
			return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
		}
		/** Absolute `YYYY-MM-DD HH:mm` timestamp for tooltips and detail rows. */
		function absoluteTime(timestamp) {
			if (!timestamp || !Number.isFinite(timestamp)) return "—";
			const date = new Date(timestamp);
			return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
		}
		/** Truncate by characters, adding an ellipsis when shortened. */
		function truncate(text, max) {
			const chars = Array.from(text);
			return chars.length <= max ? text : `${chars.slice(0, Math.max(0, max - 1)).join("")}…`;
		}
		function pad(value) {
			return value < 10 ? `0${value}` : String(value);
		}
		// src/client/hooks.ts
		/**
		* Loads one panel API route and keeps the last request winning.
		*
		* Race protection: every `reload()` (and every query/face/reloadToken change,
		* including unmount) bumps a generation counter; a response from an older
		* generation is dropped instead of overwriting the fresher state. The initial
		* state is `loading` and no request is issued during render, which keeps the
		* first render (and server-side rendering) side-effect free.
		*
		* @param reloadToken opaque value; changing it refetches (used by the panel's
		*   global refresh button without remounting the view and losing local state).
		*/
		function useApi(face, route, query, reloadToken) {
			const [state, setState] = (0, react.useState)({
				status: "loading",
				data: void 0,
				error: void 0
			});
			const generation = (0, react.useRef)(0);
			const queryKey = query ? JSON.stringify(query) : "";
			const reload = (0, react.useCallback)(() => {
				generation.current += 1;
				const current = generation.current;
				if (!face) {
					setState({
						status: "error",
						data: void 0,
						error: "memory API bridge is not wired"
					});
					return;
				}
				setState({
					status: "loading",
					data: void 0,
					error: void 0
				});
				let params;
				if (queryKey) try {
					params = JSON.parse(queryKey);
				} catch {
					params = void 0;
				}
				face.request(route, params).then((data) => {
					if (generation.current !== current) return;
					setState({
						status: "ready",
						data,
						error: void 0
					});
				}, (error) => {
					if (generation.current !== current) return;
					setState({
						status: "error",
						data: void 0,
						error: errorMessage(error)
					});
				});
			}, [
				face,
				route,
				queryKey,
				reloadToken
			]);
			(0, react.useEffect)(() => {
				reload();
				return () => {
					generation.current += 1;
				};
			}, [reload]);
			return {
				...state,
				reload
			};
		}
		/** Ticking clock used only for relative timestamps; cleans its timer up. */
		function useNow(intervalMs = 3e4) {
			const [now, setNow] = (0, react.useState)(() => Date.now());
			(0, react.useEffect)(() => {
				const timer = setInterval(() => setNow(Date.now()), intervalMs);
				return () => clearInterval(timer);
			}, [intervalMs]);
			return now;
		}
		// src/client/ui.tsx
		/** Small rounded label. */
		function Badge({ children, tone = "neutral", title }) {
			return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
				className: `dshh-badge dshh-badge-${tone}`,
				title,
				children
			});
		}
		/** Section wrapper with an optional right-aligned extra slot. */
		function Section({ title, extra, children, className }) {
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("section", {
				className: className ? `dshh-section ${className}` : "dshh-section",
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					className: "dshh-section-head",
					children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("h3", {
						className: "dshh-section-title",
						children: title
					}), extra ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						className: "dshh-section-extra",
						children: extra
					}) : null]
				}), children]
			});
		}
		/** Responsive grid of stats. */
		function StatGrid({ children }) {
			return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				className: "dshh-stat-grid",
				children
			});
		}
		/** One number tile. */
		function Stat({ label, value, hint, tone, onClick }) {
			const className = `dshh-stat${tone ? ` dshh-stat-${tone}` : ""}`;
			const content = /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					className: "dshh-stat-label",
					children: label
				}),
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					className: "dshh-stat-value",
					children: value
				}),
				hint ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					className: "dshh-stat-hint",
					children: hint
				}) : null
			] });
			if (onClick) return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
				type: "button",
				className: `${className} dshh-stat-clickable`,
				onClick,
				children: content
			});
			return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				className,
				children: content
			});
		}
		/** Horizontal budget meter, `value` out of `max`. */
		function Meter({ label, value, max, text, over }) {
			const percent = max > 0 ? Math.min(100, Math.round(value / max * 100)) : 0;
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "dshh-meter",
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					className: "dshh-meter-head",
					children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: label }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						className: "dshh-muted",
						children: text ?? `${percent}%`
					})]
				}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					className: "dshh-meter-track",
					children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						className: over ? "dshh-meter-bar dshh-meter-bar-over" : "dshh-meter-bar",
						style: { width: `${percent}%` }
					})
				})]
			});
		}
		/** Loading skeleton; must render without any request having resolved. */
		function LoadingState({ label }) {
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "dshh-state dshh-loading-state",
				"aria-busy": "true",
				"aria-live": "polite",
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", { className: "dshh-skeleton dshh-skeleton-title" }),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", { className: "dshh-skeleton" }),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", { className: "dshh-skeleton dshh-skeleton-short" }),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						className: "dshh-muted",
						children: label
					})
				]
			});
		}
		/** Load failure with a retry action. */
		function ErrorState({ title, message, retryLabel, onRetry }) {
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "dshh-state dshh-error-state",
				role: "alert",
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						className: "dshh-state-title",
						children: title
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						className: "dshh-error",
						children: message
					}),
					onRetry ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
						type: "button",
						className: "dshh-btn",
						onClick: onRetry,
						children: retryLabel
					}) : null
				]
			});
		}
		/** No-data pane. */
		function EmptyState({ title, hint, action }) {
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "dshh-state dshh-empty-state",
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						className: "dshh-state-title",
						children: title
					}),
					hint ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						className: "dshh-muted",
						children: hint
					}) : null,
					action
				]
			});
		}
		/** Tab bar. */
		function Tabs({ items, active, onChange }) {
			return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				className: "dshh-tabs",
				role: "tablist",
				children: items.map((item) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("button", {
					type: "button",
					role: "tab",
					"aria-selected": item.id === active,
					className: item.id === active ? "dshh-tab dshh-tab-active" : "dshh-tab",
					onClick: () => onChange(item.id),
					children: [item.label, item.badge ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						className: "dshh-tab-badge",
						children: item.badge
					}) : null]
				}, item.id))
			});
		}
		/** Filter segmented control (single select). */
		function FilterSelect({ label, value, options, onChange }) {
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
				className: "dshh-filter",
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
					className: "dshh-filter-label",
					children: label
				}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("select", {
					className: "dshh-select",
					value,
					onChange: (event) => onChange(event.target.value),
					children: options.map((option) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {
						value: option.value,
						children: option.label
					}, option.value))
				})]
			});
		}
		/** Two-column key/value list used by the detail and overview panes. */
		function KeyValue({ rows }) {
			return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("dl", {
				className: "dshh-kv",
				children: rows.map((row) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					className: "dshh-kv-row",
					children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("dt", {
						className: "dshh-kv-key",
						children: row.label
					}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("dd", {
						className: row.mono ? "dshh-kv-value dshh-mono" : "dshh-kv-value",
						children: row.value
					})]
				}, row.label))
			});
		}
		/** Wrap chips, optionally clickable (memory ids, tags). */
		function Chips({ items, emptyLabel, onSelect }) {
			if (items.length === 0) return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
				className: "dshh-muted",
				children: emptyLabel ?? "—"
			});
			return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
				className: "dshh-chips",
				children: items.map((item) => {
					const label = /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						className: "dshh-chip-label",
						children: item
					});
					return onSelect ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
						type: "button",
						className: "dshh-chip dshh-chip-button",
						onClick: () => onSelect(item),
						children: label
					}, item) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						className: "dshh-chip",
						children: label
					}, item);
				})
			});
		}
		/** Copy-to-clipboard button; degrades to a no-op without the Clipboard API. */
		function CopyButton({ text, label, copiedLabel }) {
			const [copied, setCopied] = (0, react.useState)(false);
			const onCopy = (0, react.useCallback)(() => {
				const clipboard = typeof navigator === "undefined" ? void 0 : navigator.clipboard;
				if (!clipboard?.writeText) return;
				clipboard.writeText(text).then(() => {
					setCopied(true);
					window.setTimeout(() => setCopied(false), 1500);
				}, () => void 0);
			}, [text]);
			return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
				type: "button",
				className: "dshh-btn dshh-btn-small",
				onClick: onCopy,
				children: copied ? copiedLabel : label
			});
		}
		// src/client/markdown.tsx
		/**
		* Minimal, XSS-safe markdown renderer.
		*
		* The panel must never inject raw HTML strings, so markdown is parsed
		* into React nodes here. Supported: fenced code, ATX headings, ordered and
		* unordered lists (one nesting level chain via indentation), blockquotes,
		* pipe tables, horizontal rules, paragraphs and inline code / bold / italic /
		* links / `[[wiki links]]`. Raw HTML is intentionally *not* supported and is
		* rendered as text.
		*/
		const INLINE_PATTERN = /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\n]+\*|_[^_\n]+_|\[[^\]\n]+\]\([^)\s]+\)|\[\[[^\]\n]+\]\])/g;
		const SAFE_LINK = /^(?:https?:\/\/|mailto:|\/|\.{0,2}\/|#)/i;
		const BLOCK_START = /^(?:#{1,6}\s|>\s?|```|~~~|\s*[-*+]\s+|\s*\d+[.)]\s+|\s*\|)/;
		/** Render markdown source as React nodes. */
		function Markdown({ text, className }) {
			return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				className: className ? `dshh-md ${className}` : "dshh-md",
				children: renderBlocks(text.split(/\r?\n/))
			});
		}
		function renderBlocks(lines) {
			const out = [];
			let index = 0;
			let key = 0;
			while (index < lines.length) {
				const line = lines[index] ?? "";
				if (!line.trim()) {
					index += 1;
					continue;
				}
				const fence = /^\s*(```|~~~)\s*([\w+-]*)\s*$/.exec(line);
				if (fence) {
					const marker = fence[1] ?? "```";
					const language = fence[2] ?? "";
					const body = [];
					index += 1;
					while (index < lines.length && !(lines[index] ?? "").trimStart().startsWith(marker)) {
						body.push(lines[index] ?? "");
						index += 1;
					}
					index += 1;
					out.push(/* @__PURE__ */ (0, react_jsx_runtime.jsx)("pre", {
						className: "dshh-md-pre",
						"data-language": language || void 0,
						children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("code", { children: body.join("\n") })
					}, `code-${key++}`));
					continue;
				}
				const heading = /^(#{1,6})\s+(.*)$/.exec(line);
				if (heading) {
					const Tag = `h${Math.min(6, heading[1]?.length ?? 1)}`;
					out.push(/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Tag, {
						className: "dshh-md-heading",
						children: renderInline(heading[2] ?? "", `h-${key}`)
					}, `h-${key++}`));
					index += 1;
					continue;
				}
				if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
					out.push(/* @__PURE__ */ (0, react_jsx_runtime.jsx)("hr", { className: "dshh-md-hr" }, `hr-${key++}`));
					index += 1;
					continue;
				}
				if (/^\s*>/.test(line)) {
					const quote = [];
					while (index < lines.length && /^\s*>/.test(lines[index] ?? "")) {
						quote.push((lines[index] ?? "").replace(/^\s*>\s?/, ""));
						index += 1;
					}
					out.push(/* @__PURE__ */ (0, react_jsx_runtime.jsx)("blockquote", {
						className: "dshh-md-quote",
						children: renderBlocks(quote)
					}, `quote-${key++}`));
					continue;
				}
				if (isTableStart(lines, index)) {
					const table = consumeTable(lines, index);
					out.push(/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("table", {
						className: "dshh-md-table",
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("thead", { children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("tr", { children: table.header.map((cell, cellIndex) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)("th", { children: renderInline(cell, `th-${cellIndex}`) }, cellIndex)) }) }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("tbody", { children: table.rows.map((row, rowIndex) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)("tr", { children: row.map((cell, cellIndex) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)("td", { children: renderInline(cell, `td-${rowIndex}-${cellIndex}`) }, cellIndex)) }, rowIndex)) })]
					}, `table-${key++}`));
					index = table.next;
					continue;
				}
				if (isListStart(lines, index)) {
					const items = consumeListItems(lines, index);
					const [node, next] = renderList(items.items, 0, 0, `list-${key++}`);
					out.push(/* @__PURE__ */ (0, react_jsx_runtime.jsx)(react.Fragment, { children: node }, `list-wrap-${key}`));
					index = items.next;
					continue;
				}
				const paragraph = [];
				while (index < lines.length) {
					const current = lines[index] ?? "";
					if (!current.trim()) break;
					if (paragraph.length > 0 && BLOCK_START.test(current)) break;
					paragraph.push(current.trim());
					index += 1;
				}
				out.push(/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
					className: "dshh-md-p",
					children: renderInline(paragraph.join(" "), `p-${key}`)
				}, `p-${key++}`));
			}
			return out;
		}
		function isListStart(lines, index) {
			return /^(\s*)([-*+]|\d+[.)])\s+/.test(lines[index] ?? "");
		}
		function consumeListItems(lines, start) {
			const items = [];
			let index = start;
			while (index < lines.length) {
				const line = lines[index] ?? "";
				const match = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
				if (!match) break;
				const indent = match[1]?.length ?? 0;
				items.push({
					level: Math.floor(indent / 2),
					ordered: /\d/.test(match[2] ?? ""),
					text: match[3] ?? ""
				});
				index += 1;
			}
			return {
				items,
				next: index
			};
		}
		function renderList(items, start, baseLevel, prefix) {
			const ordered = items[start]?.ordered ?? false;
			const nodes = [];
			let index = start;
			while (index < items.length) {
				const item = items[index];
				if (!item || item.level < baseLevel) break;
				if (item.level > baseLevel) item.level = baseLevel;
				const children = [renderInline(item.text, `${prefix}-${index}`)];
				index += 1;
				if (index < items.length && (items[index]?.level ?? baseLevel) > baseLevel) {
					const deeper = items[index]?.level ?? baseLevel;
					const [sublist, next] = renderList(items, index, deeper, `${prefix}-${index}`);
					children.push(/* @__PURE__ */ (0, react_jsx_runtime.jsx)(react.Fragment, { children: sublist }, `${prefix}-sub-${index}`));
					index = next;
				}
				nodes.push(/* @__PURE__ */ (0, react_jsx_runtime.jsx)("li", { children }, `${prefix}-item-${index}`));
			}
			return [ordered ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("ol", {
				className: "dshh-md-list",
				children: nodes
			}) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("ul", {
				className: "dshh-md-list",
				children: nodes
			}), index];
		}
		function isTableStart(lines, index) {
			const head = lines[index] ?? "";
			const separator = lines[index + 1] ?? "";
			return head.includes("|") && /^\s*\|?\s*:?-{2,}/.test(separator);
		}
		function consumeTable(lines, start) {
			const header = splitRow(lines[start] ?? "");
			const rows = [];
			let index = start + 2;
			while (index < lines.length && (lines[index] ?? "").includes("|") && (lines[index] ?? "").trim()) {
				rows.push(splitRow(lines[index] ?? ""));
				index += 1;
			}
			return {
				header,
				rows,
				next: index
			};
		}
		function splitRow(line) {
			return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
		}
		function renderInline(text, keyPrefix) {
			const nodes = [];
			let cursor = 0;
			let piece = 0;
			const pattern = new RegExp(INLINE_PATTERN.source, "g");
			let match;
			while ((match = pattern.exec(text)) !== null) {
				if (match.index > cursor) nodes.push(text.slice(cursor, match.index));
				const token = match[0];
				const key = `${keyPrefix}-${piece++}`;
				nodes.push(renderToken(token, key));
				cursor = match.index + token.length;
			}
			if (cursor < text.length) nodes.push(text.slice(cursor));
			return nodes;
		}
		function renderToken(token, key) {
			if (token.startsWith("`")) return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("code", {
				className: "dshh-md-code",
				children: token.slice(1, -1)
			}, key);
			if (token.startsWith("**") || token.startsWith("__")) return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", { children: renderInline(token.slice(2, -2), key) }, key);
			if (token.startsWith("*") || token.startsWith("_")) return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("em", { children: renderInline(token.slice(1, -1), key) }, key);
			if (token.startsWith("[[")) return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
				className: "dshh-md-wikilink",
				children: token.slice(2, -2)
			}, key);
			const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(token);
			if (link) {
				const label = link[1] ?? "";
				const href = link[2] ?? "";
				if (!SAFE_LINK.test(href)) return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: label }, key);
				return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("a", {
					className: "dshh-link",
					href,
					target: "_blank",
					rel: "noreferrer noopener",
					children: label
				}, key);
			}
			return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(react.Fragment, { children: token }, key);
		}
		// src/client/views.tsx
		const TYPE_KEYS = {
			user: "typeUser",
			feedback: "typeFeedback",
			project: "typeProject",
			reference: "typeReference"
		};
		const STATUS_KEYS = {
			active: "statusActive",
			superseded: "statusSuperseded",
			archived: "statusArchived",
			dropped: "statusDropped"
		};
		function typeLabel(t, type) {
			return t(TYPE_KEYS[type] ?? "typeUser");
		}
		function statusLabel(t, status) {
			return t(STATUS_KEYS[status] ?? "statusActive");
		}
		function statusTone(status) {
			if (status === "active") return "success";
			if (status === "superseded") return "warn";
			return "neutral";
		}
		function typeTone(type) {
			if (type === "feedback") return "warn";
			if (type === "project") return "accent";
			if (type === "reference") return "success";
			return "neutral";
		}
		/** Shared loading / error gate for per-view requests. */
		function gate(t, state, retryKey) {
			if (state.status === "loading") return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(LoadingState, { label: t("loading") });
			if (state.status === "error") return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(ErrorState, {
				title: t("error"),
				message: state.error ?? "",
				retryLabel: t(retryKey),
				onRetry: state.reload
			});
		}
		/** Converts `"all"` or a shard name into filter options. */
		function shardOptions(t, shards) {
			const options = [{
				value: "all",
				label: t("all")
			}, {
				value: "user",
				label: typeLabel(t, "user")
			}, {
				value: "shared",
				label: t("shared")
			}];
			for (const shard of shards ?? []) options.push({
				value: shard.name,
				label: shard.label || shard.name
			});
			return options;
		}
		/** Home snapshot: totals, project, budgets, index health, shards, projects. */
		function OverviewView({ t, overview, onOpenShard, onOpenIndex, onOpenContext, onDreamUndo }) {
            const [undoNotice,setUndoNotice]=(0, react.useState)(null);
            const [undoBusy,setUndoBusy]=(0, react.useState)(false);
            async function undoDream(batch,key){
                if(undoBusy)return;
                setUndoBusy(true);setUndoNotice(null);
                try { await onDreamUndo(batch,key); setUndoNotice('撤回完成'); overview.reload(); }
                catch(error){setUndoNotice(error.message || '撤回失败');}
                finally{setUndoBusy(false);}
            }
			const data = overview.data;
			if (overview.status === "loading") return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(LoadingState, { label: t("loading") });
			if (overview.status === "error") return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(ErrorState, {
				title: t("error"),
				message: overview.error ?? "",
				retryLabel: t("retry"),
				onRetry: overview.reload
			});
			if (!data) return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(EmptyState, {
				title: t("empty"),
				hint: t("noProject")
			});
			const dream = data.dream;
            const totals = data.totals;
			const budget = data.budget;
			const context = data.context;
			const index = data.index;
			const issues = data.issues ?? [];
			const fileErrors = data.fileErrors ?? [];
			const indexFiles = index?.files ?? [];
			const indexBytes = indexFiles.reduce((sum, file) => sum + (file.bytes ?? 0), 0);
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "dshh-overview",
                children: [dream && (0, react_jsx_runtime.jsx)(Section,{title:"梦境 / Dream",children:
                    (()=>{
                      const labels={pending:'待运行',idle:'空闲',running:'运行中',done:'完成',partial_done:'部分完成',failed:'失败',no_candidates:'无待处理项',blocked:'受阻'};
                      const last=value=>value?new Date(value).toLocaleString('zh-CN'):'尚未运行';
                      return ['机械梦 '+(labels[dream.mechanical]??'未知')+'，上次成功 '+last(dream.lastSuccess?.mechanical),
                        '语义梦 '+(dream.semanticMessage??labels[dream.judgment]??'未知')+'，上次成功 '+last(dream.lastSuccess?.judgment),
                        '隔离 '+(dream.quarantinedCount??0)+' 项','错误 '+(dream.error??'无')].join(' · ');
                    })()}),
                    (dream?.undoEntries?.length>0 || dream?.reports?.length>0) && onDreamUndo && (0, react_jsx_runtime.jsxs)(Section,{title:'梦后日报 · 撤回',children:[
                        undoNotice && (0, react_jsx_runtime.jsx)('div',{role:'status',children:undoNotice}),
                        ...(dream.reports??[]).map(report=>(0,react_jsx_runtime.jsx)('p',{children:report.rows.map(row=>row.key+' '+({pending:'待提交',committed:'已提交',undone:'已撤回',conflict_stale:'冲突',circuit_open:'已熔断',failed:'失败',unselected:'未选'}[row.status]??row.status)).join('，')},report.batch)),
                        ...Array.from(new Set((dream.undoEntries??[]).map(entry=>entry.batch))).map(batch=>(0, react_jsx_runtime.jsxs)('div',{
                            children:[(0, react_jsx_runtime.jsx)('button',{type:'button',disabled:undoBusy,onClick:()=>undoDream(batch),children:'撤回整批 '+batch}),
                                ...dream.undoEntries.filter(entry=>entry.batch===batch).map(({key})=>(0, react_jsx_runtime.jsx)('button',{
                                    type:'button',disabled:undoBusy,onClick:()=>undoDream(batch,key),children:'撤回 '+key
                                },key))]
                        },batch))
                    ]}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Section, {
						title: t("totals"),
						children: /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(StatGrid, { children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Stat, {
								label: t("records"),
								value: formatCount(totals?.records)
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Stat, {
								label: t("active"),
								value: formatCount(totals?.active),
								tone: "success"
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Stat, {
								label: t("superseded"),
								value: formatCount(totals?.superseded)
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Stat, {
								label: t("archived"),
								value: formatCount(totals?.archived)
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Stat, {
								label: t("pinned"),
								value: formatCount(totals?.pinned)
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Stat, {
								label: t("bytes"),
								value: formatBytes(totals?.bytes)
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Stat, {
								label: t("tokens"),
								value: formatCount(totals?.tokens)
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Stat, {
								label: t("shards"),
								value: formatCount(totals?.shards)
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Stat, {
								label: t("projects"),
								value: formatCount(totals?.projects)
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Stat, {
								label: t("trash"),
								value: formatCount(totals?.trash)
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Stat, {
								label: t("digests"),
								value: formatCount(totals?.digests)
							})
						] })
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Section, {
						title: t("home"),
						children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(KeyValue, { rows: [
							{
								label: t("home"),
								value: data.home,
								mono: true
							},
							{
								label: t("project"),
								value: data.projectName ?? data.project ?? t("noProject")
							},
							{
								label: t("generatedAtLabel"),
								value: absoluteTime(data.generatedAt)
							}
						] })
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)(Section, {
						title: t("budget"),
						extra: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							type: "button",
							className: "dshh-btn dshh-btn-small",
							onClick: onOpenContext,
							children: t("tabContext")
						}),
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Meter, {
							label: t("budgetUsed"),
							value: context?.tokensEstimate ?? 0,
							max: context?.budgetTokens ?? budget?.injectTokens ?? 0,
							text: `${formatCount(context?.tokensEstimate)} / ${formatCount(context?.budgetTokens ?? budget?.injectTokens)}`,
							over: context?.atBudget
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(StatGrid, { children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Stat, {
								label: t("hotEntries"),
								value: formatCount(context?.hotEntries ?? budget?.hotEntries)
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Stat, {
								label: t("injectTokens"),
								value: formatCount(budget?.injectTokens)
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Stat, {
								label: t("maxPinned"),
								value: formatCount(budget?.maxPinned)
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Stat, {
								label: t("contextIds"),
								value: formatCount(context?.ids?.length),
								hint: context?.atBudget ? t("atBudget") : t("withinBudget"),
								tone: context?.atBudget ? "warn" : void 0
							})
						] })]
					}),
                    data.timings ? (0, react_jsx_runtime.jsx)(Section, {
                        title: t("timings"), children: (0, react_jsx_runtime.jsx)(StatGrid, {
                            children: [["searchP50Ms", "searchP50"], ["searchP95Ms", "searchP95"],
                                ["lastIndexColdLoadMs", "indexCold"], ["lastIndexRebuildMs", "indexRebuild"]].map(([key, label]) =>
                                (0, react_jsx_runtime.jsx)(Stat, {label: t(label),
                                    value: data.timings[key] == null ? "—" : data.timings[key] + " ms"}, key))
                        })
                    }) : null,
					data.health || data.extraction ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Section, {
						title: t("health"),
						children: /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(StatGrid, { children: [data.health ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Stat, {
								label: t("overBudget"),
								value: data.health.overBudget ? t("atBudget") : t("withinBudget"),
								tone: data.health.overBudget ? "warn" : "success"
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Stat, {
								label: t("duplicateCandidates"),
								value: formatCount(data.health.duplicateCandidates)
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Stat, {
								label: t("orphans"),
								value: formatCount(data.health.orphans)
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Stat, {
								label: t("lastConsolidate"),
								value: relativeTime(data.health.lastConsolidate, Date.now(), t)
							})
						] }) : null, data.extraction ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Stat, {
							label: t("pending"),
							value: formatCount(data.extraction.pending)
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Stat, {
							label: t("failed"),
							value: formatCount(data.extraction.failed),
							tone: data.extraction.failed > 0 ? "danger" : void 0
						})] }) : null] })
					}) : null,
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Section, {
						title: t("indexHealth"),
						extra: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							type: "button",
							className: "dshh-btn dshh-btn-small",
							onClick: onOpenIndex,
							children: t("tabIndex")
						}),
						children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(KeyValue, { rows: [
							{
								label: t("seq"),
								value: `${index?.seq ?? "—"}`,
								mono: true
							},
							{
								label: t("status"),
								value: index?.stale ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Badge, {
									tone: "warn",
									children: t("stale")
								}) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Badge, {
									tone: "success",
									children: t("fresh")
								})
							},
							{
								label: t("manifest"),
								value: index?.manifest ? `${absoluteTime(index.manifest.builtAt)} · ${formatBytes(index.manifest.bytes)}` : t("none")
							},
							{
								label: t("files"),
								value: String(indexFiles.length)
							},
							{
								label: t("indexBytes"),
								value: formatBytes(indexBytes)
							}
						] })
					}),
					Object.keys(data.byType ?? {}).length > 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Section, {
						title: t("byType"),
						children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							className: "dshh-chip-grid",
							children: Object.entries(data.byType).map(([key, count]) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Badge, {
								tone: typeTone(key),
								children: `${typeLabel(t, key)} ${formatCount(count)}`
							}, key))
						})
					}) : null,
					Object.keys(data.byHarness ?? {}).length > 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Section, {
						title: t("byHarness"),
						children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							className: "dshh-chip-grid",
							children: Object.entries(data.byHarness).map(([key, count]) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Badge, { children: `${key} ${formatCount(count)}` }, key))
						})
					}) : null,
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Section, {
						title: t("shardTable"),
						children: data.shards.length === 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
							className: "dshh-muted",
							children: t("empty")
						}) : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("table", {
							className: "dshh-table",
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("thead", { children: /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("tr", { children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("th", { children: t("shardName") }),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("th", { children: t("shardTotal") }),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("th", { children: t("shardActive") }),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("th", { children: t("pinned") }),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("th", { children: t("bytes") }),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("th", { children: t("shardUpdated") })
							] }) }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("tbody", { children: data.shards.map((shard) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("tr", { children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("td", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									type: "button",
									className: "dshh-link-button",
									onClick: () => onOpenShard(shard.name),
									children: shard.label || shard.name
								}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
									className: "dshh-muted dshh-small",
									children: shard.name
								})] }),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("td", { children: formatCount(shard.total) }),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("td", { children: formatCount(shard.active) }),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("td", { children: formatCount(shard.pinned) }),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("td", { children: formatBytes(shard.bytes) }),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("td", { children: relativeTime(shard.lastUpdated, Date.now(), t) })
							] }, shard.name)) })]
						})
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Section, {
						title: t("projects"),
						children: data.projects.length === 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
							className: "dshh-muted",
							children: t("noProject")
						}) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							className: "dshh-project-list",
							children: data.projects.map((project) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(ProjectCard, {
								project,
								t,
								onOpenShard
							}, project.id))
						})
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Section, {
						title: t("issues"),
						children: issues.length === 0 && fileErrors.length === 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
							className: "dshh-muted",
							children: t("noIssues")
						}) : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("ul", {
							className: "dshh-issue-list",
							children: [issues.map((issue, issueIndex) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("li", {
								className: "dshh-issue",
								children: [
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Badge, {
										tone: issue.level === "error" ? "danger" : "warn",
										children: issue.level
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
										className: "dshh-issue-code dshh-mono",
										children: issue.code
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: issue.message })
								]
							}, `${issue.code}-${issueIndex}`)), fileErrors.map((fileError, fileIndex) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("li", {
								className: "dshh-issue",
								children: [
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Badge, {
										tone: "danger",
										children: t("fileErrors")
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
										className: "dshh-mono",
										children: fileError.file
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: fileError.message })
								]
							}, `file-${fileIndex}`))]
						})
					})
				]
			});
		}
		function ProjectCard({ project, t, onOpenShard }) {
			const shard = project.shards[0] ?? project.id;
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "dshh-card dshh-project",
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "dshh-project-head",
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							type: "button",
							className: "dshh-link-button dshh-project-name",
							onClick: () => onOpenShard(shard),
							children: project.name || project.slug || project.id
						}), project.registered ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Badge, {
							tone: "success",
							children: "registered"
						}) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Badge, { children: t("none") })]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						className: "dshh-muted dshh-small dshh-mono",
						children: project.id
					}),
					project.paths.length > 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						className: "dshh-project-paths",
						children: project.paths.map((path) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							className: "dshh-mono dshh-small",
							children: truncate(path, 72)
						}, path))
					}) : null,
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						className: "dshh-project-meta dshh-muted dshh-small",
						children: `${t("shardTotal")} ${formatCount(project.total)} · ${t("pinned")} ${formatCount(project.pinned)} · ${t("updated")} ${relativeTime(project.lastUpdated, Date.now(), t)}`
					})
				]
			});
		}
		/** Filterable list of memories for one shard (or all shards). */
		function MemoriesView({ face, t, refreshToken, shard, onShardChange, shards, onOpenMemory }) {
			const now = useNow();
			const [type, setType] = (0, react.useState)("all");
			const [status, setStatus] = (0, react.useState)("all");
			const [query, setQuery] = (0, react.useState)("");
			const result = useApi(face, "memories.list", {
				shard,
				includeInactive: true
			}, refreshToken);
			const rows = (0, react.useMemo)(() => {
				const all = result.data?.rows ?? [];
				const needle = query.trim().toLowerCase();
				return all.filter((row) => {
					if (type !== "all" && row.type !== type) return false;
					if (status !== "all" && row.status !== status) return false;
					if (!needle) return true;
					return row.title.toLowerCase().includes(needle) || row.description.toLowerCase().includes(needle) || row.preview.toLowerCase().includes(needle) || row.tags.some((tag) => tag.toLowerCase().includes(needle)) || row.id.toLowerCase().includes(needle);
				});
			}, [
				result.data,
				type,
				status,
				query
			]);
			const loading = gate(t, result, "retry");
			if (loading) return loading;
			if (!result.data) return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(EmptyState, { title: t("empty") });
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "dshh-list-view",
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "dshh-toolbar",
						children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)(FilterSelect, {
								label: t("filterShard"),
								value: shard,
								options: shardOptions(t, shards),
								onChange: onShardChange
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)(FilterSelect, {
								label: t("filterType"),
								value: type,
								options: [
									{
										value: "all",
										label: t("all")
									},
									{
										value: "user",
										label: t("typeUser")
									},
									{
										value: "feedback",
										label: t("typeFeedback")
									},
									{
										value: "project",
										label: t("typeProject")
									},
									{
										value: "reference",
										label: t("typeReference")
									}
								],
								onChange: setType
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)(FilterSelect, {
								label: t("filterStatus"),
								value: status,
								options: [
									{
										value: "all",
										label: t("all")
									},
									{
										value: "active",
										label: t("statusActive")
									},
									{
										value: "superseded",
										label: t("statusSuperseded")
									},
									{
										value: "archived",
										label: t("statusArchived")
									}
								],
								onChange: setStatus
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
								className: "dshh-filter dshh-filter-grow",
								children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									className: "dshh-filter-label",
									children: t("search")
								}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
									className: "dshh-input",
									type: "search",
									value: query,
									placeholder: t("searchPlaceholder"),
									onChange: (event) => setQuery(event.target.value)
								})]
							})
						]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "dshh-list-meta dshh-muted",
						children: [t("loadedRows", {
							shown: rows.length,
							total: result.data.total
						}), result.data.label ? ` · ${result.data.label}` : ""]
					}),
					rows.length === 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)(EmptyState, { title: query || type !== "all" || status !== "all" ? t("noMatch") : t("empty") }) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						className: "dshh-rows",
						children: rows.map((row) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(MemoryRow, {
							row,
							t,
							now,
							onOpen: onOpenMemory
						}, `${row.scope}:${row.id}`))
					})
				]
			});
		}
		function MemoryRow({ row, t, now, onOpen }) {
			const description = row.description || row.preview;
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("button", {
				type: "button",
				className: "dshh-row",
				onClick: () => onOpen(row.id, row.scope),
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "dshh-row-head",
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							className: "dshh-row-title",
							children: row.title
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
							className: "dshh-row-badges",
							children: [
								row.pinned ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Badge, {
									tone: "accent",
									children: t("pinned")
								}) : null,
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Badge, {
									tone: typeTone(row.type),
									children: typeLabel(t, row.type)
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Badge, {
									tone: statusTone(row.status),
									children: statusLabel(t, row.status)
								})
							]
						})]
					}),
					description ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						className: "dshh-row-desc",
						children: description
					}) : null,
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "dshh-row-meta dshh-muted",
						children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								className: "dshh-mono",
								children: row.id
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: `${t("updated")} ${relativeTime(row.updated, now, t)}` }),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: `${t("importance")} ${row.importance}` }),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: `${formatCount(row.tokens)} ${t("tokens")}` })
						]
					})
				]
			});
		}
		/** Full projection of one memory, including body markdown and raw file text. */
		function DetailView({ face, t, refreshToken, id, shard, onBack, onOpenMemory }) {
			const now = useNow();
			const result = useApi(face, "memory.read", {
				id, shard,
				history: true
			}, refreshToken);
			const back = /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
				type: "button",
				className: "dshh-btn dshh-btn-small",
				onClick: onBack,
				children: `← ${t("back")}`
			});
			const loading = gate(t, result, "retry");
			if (loading) return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "dshh-detail",
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					className: "dshh-detail-head",
					children: back
				}), loading]
			});
			if (!result.data) return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "dshh-detail",
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					className: "dshh-detail-head",
					children: back
				}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(EmptyState, {
					title: t("notFound"),
					hint: id
				})]
			});
			const memory = result.data;
			const raw = memory.raw ?? "";
			const frontmatter = JSON.stringify(memory.frontmatter ?? {}, null, 2);
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "dshh-detail",
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "dshh-detail-head",
						children: [back, /* @__PURE__ */ (0, react_jsx_runtime.jsx)(CopyButton, {
							text: raw,
							label: t("copy"),
							copiedLabel: t("copied")
						})]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("h3", {
						className: "dshh-detail-title",
						children: memory.title
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "dshh-row-badges",
						children: [
							memory.pinned ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Badge, {
								tone: "accent",
								children: t("pinned")
							}) : null,
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Badge, {
								tone: typeTone(memory.type),
								children: typeLabel(t, memory.type)
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Badge, {
								tone: statusTone(memory.status),
								children: statusLabel(t, memory.status)
							}),
							memory.category ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Badge, { children: memory.category }) : null
						]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Section, {
						title: t("detailFromList"),
						children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(KeyValue, { rows: [
							{
								label: t("id"),
								value: memory.id,
								mono: true
							},
							{
								label: t("scope"),
								value: memory.scope
							},
							{
								label: t("project"),
								value: memory.projectName ?? memory.project ?? t("noProject")
							},
							{
								label: t("harness"),
								value: memory.harness || t("none")
							},
							{
								label: t("importance"),
								value: String(memory.importance)
							},
							{
								label: t("confidence"),
								value: String(memory.confidence)
							},
							{
								label: t("created"),
								value: absoluteTime(memory.created)
							},
							{
								label: t("updated"),
								value: absoluteTime(memory.updated)
							},
							{
								label: t("lastUsed"),
								value: memory.lastUsed ? absoluteTime(memory.lastUsed) : t("none")
							},
							{
								label: t("usedCount"),
								value: String(memory.usedCount)
							},
							{
								label: t("validFrom"),
								value: absoluteTime(memory.validFrom)
							},
							{
								label: t("validTo"),
								value: memory.validTo ? absoluteTime(memory.validTo) : t("none")
							},
							{
								label: t("evidence"),
								value: String(memory.evidence)
							},
							{
								label: t("filePath"),
								value: memory.filePath,
								mono: true
							},
							{
								label: t("bytes"),
								value: `${formatBytes(memory.bytes)} · ${formatCount(memory.tokens)} ${t("tokens")}`
							}
						] })
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Section, {
						title: t("tags"),
						children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Chips, {
							items: memory.tags ?? [],
							emptyLabel: t("none")
						})
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Section, {
						title: t("entities"),
						children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Chips, {
							items: memory.entities ?? [],
							emptyLabel: t("none")
						})
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Section, {
						title: t("links"),
						children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Chips, {
							items: memory.links ?? [],
							emptyLabel: t("none"),
							onSelect: onOpenMemory
						})
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Section, {
						title: t("backlinks"),
						children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Chips, {
							items: memory.backlinks ?? [],
							emptyLabel: t("none"),
							onSelect: onOpenMemory
						})
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Section, {
						title: t("supersedes"),
						children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Chips, {
							items: memory.supersedes ?? [],
							emptyLabel: t("none"),
							onSelect: onOpenMemory
						})
					}),
					memory.supersededBy ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Section, {
						title: t("supersededBy"),
						children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Chips, {
							items: [memory.supersededBy],
							onSelect: onOpenMemory
						})
					}) : null,
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Section, {
						title: t("content"),
						children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Markdown, {
							text: memory.content ?? "",
							className: "dshh-detail-body"
						})
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)(Section, {
						title: t("raw"),
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("details", {
							className: "dshh-details",
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("summary", { children: `${t("raw")} · ${formatBytes(memory.bytes)}` }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("pre", {
								className: "dshh-pre dshh-pre-wrap",
								children: raw
							})]
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("details", {
							className: "dshh-details",
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("summary", { children: t("frontmatter") }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("pre", {
								className: "dshh-pre dshh-pre-wrap",
								children: frontmatter
							})]
						})]
					}),
					memory.history && memory.history.length > 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Section, {
						title: t("history"),
						children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							className: "dshh-rows",
							children: memory.history.map((row, index) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(MemoryRow, {
								row,
								t,
								now,
								onOpen: onOpenMemory
							}, `${row.id}-${index}`))
						})
					}) : null
				]
			});
		}
		/** Verbatim `MEMORY.md` shard index text (the injected hot index, read-only). */
		function IndexView({ face, t, refreshToken, shard, onShardChange, shards }) {
			const result = useApi(face, "index.read", { shard }, refreshToken);
			const [part, setPart] = (0, react.useState)("all");
			const loading = gate(t, result, "retry");
			if (loading) return loading;
			const data = result.data;
			if (!data) return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(EmptyState, {
				title: t("emptyIndex"),
				hint: t("indexHint")
			});
			const parts = data.parts ?? [];
			const selected = part === "all" ? void 0 : parts.find((item) => item.shard === part);
			const text = selected ? selected.text : data.text;
			const partOptions = [{
				value: "all",
				label: `${t("all")} · ${parts.length} ${t("parts")}`
			}, ...parts.map((item) => ({
				value: item.shard,
				label: item.label || item.shard
			}))];
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "dshh-index-view",
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "dshh-toolbar",
						children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)(FilterSelect, {
								label: t("filterShard"),
								value: shard,
								options: shardOptions(t, shards),
								onChange: onShardChange
							}),
							parts.length > 1 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)(FilterSelect, {
								label: t("parts"),
								value: part,
								options: partOptions,
								onChange: setPart
							}) : null,
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								className: "dshh-toolbar-meta dshh-muted",
								children: `${formatBytes(data.bytes)} · ${t("generatedAtLabel")} ${absoluteTime(data.generatedAt)}`
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)(CopyButton, {
								text,
								label: t("copy"),
								copiedLabel: t("copied")
							})
						]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						className: "dshh-muted dshh-small",
						children: t(shard === "shared" ? "sharedIndexHint" : "indexHint")
					}),
					text.trim() ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("pre", {
						className: "dshh-pre dshh-pre-wrap",
						children: text
					}) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)(EmptyState, { title: t("emptyIndex") })
				]
			});
		}
		/** Replay of the hot-index block injected at session start. */
		function ContextView({ face, t, refreshToken, onOpenMemory }) {
			const result = useApi(face, "context.preview", void 0, refreshToken);
			const loading = gate(t, result, "retry");
			if (loading) return loading;
			const context = result.data;
			if (!context) return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(EmptyState, { title: t("emptyContext") });
			const ids = context.ids ?? [];
			const text = context.text ?? "";
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "dshh-context-view",
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "dshh-toolbar",
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							className: "dshh-toolbar-meta dshh-muted",
							children: t("contextHint")
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(CopyButton, {
							text,
							label: t("copy"),
							copiedLabel: t("copied")
						})]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Meter, {
						label: t("budgetUsed"),
						value: context.tokensEstimate,
						max: context.budgetTokens,
						text: `${formatCount(context.tokensEstimate)} / ${formatCount(context.budgetTokens)}`,
						over: context.atBudget
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)(StatGrid, { children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Stat, {
							label: t("tokensEstimate"),
							value: formatCount(context.tokensEstimate)
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Stat, {
							label: t("hotEntries"),
							value: formatCount(context.hotEntries)
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Stat, {
							label: t("contextIds"),
							value: formatCount(ids.length)
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Stat, {
							label: t("status"),
							value: context.atBudget ? t("atBudget") : t("withinBudget"),
							tone: context.atBudget ? "warn" : "success"
						})
					] }),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Section, {
						title: t("budget"),
						children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(KeyValue, { rows: [
							{
								label: t("cwd"),
								value: context.cwd ?? t("none"),
								mono: true
							},
							{
								label: t("project"),
								value: context.projectName ?? context.projectId ?? t("noProject")
							},
							{
								label: t("shards"),
								value: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Chips, {
									items: context.shards ?? [],
									emptyLabel: t("none")
								})
							},
							{
								label: t("bytes"),
								value: formatBytes(context.bytes)
							}
						] })
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Section, {
						title: t("contextIds"),
						children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Chips, {
							items: ids,
							emptyLabel: t("none"),
							onSelect: onOpenMemory
						})
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Section, {
						title: t("tabContext"),
						children: text.trim() ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("pre", {
							className: "dshh-pre dshh-pre-wrap",
							children: text
						}) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)(EmptyState, { title: t("emptyContext") })
					})
				]
			});
		}
		// src/client/browser.tsx
		const TABS = [
			{
				id: "overview",
				key: "tabOverview"
			},
			{
				id: "memories",
				key: "tabMemories"
			},
			{
				id: "index",
				key: "tabIndex"
			},
			{
				id: "context",
				key: "tabContext"
			}
		];
		/** Fallback translator used when the slot does not hand us a locale binding. */
		const identityTranslate = (key, params) => {
			if (!params) return key;
			let text = key;
			for (const [name, value] of Object.entries(params)) text = text.split(`{${name}}`).join(String(value));
			return text;
		};
		/**
		* Left-column memory browser: a read-only window into the HarnMem store.
		*
		* Five screens share one shell: overview (home snapshot), memories list,
		* memory detail, verbatim index text and the injected-context preview. All
		* data goes through `face.request()` (host `/api/harnmem/*`); every view owns
		* its loading/empty/error pane and the shared error boundary keeps a broken
		* screen from taking the host layout down.
		*/
		function MemoryPanel({ t, makeFace, subscribeCwd }) {
			const translate = t ?? identityTranslate;
			const [workspace, setWorkspace] = (0, react.useState)("");
			const [tab, setTab] = (0, react.useState)("overview");
			const [refreshToken, setRefreshToken] = (0, react.useState)(0);
			const refresh = (0, react.useCallback)(() => setRefreshToken((value) => value + 1), []);
			const directoryFace = (0, react.useMemo)(() => makeFace(() => void 0), [makeFace]);
			const projects = useApi(directoryFace, "projects.all", void 0, refreshToken);
			const face = (0, react.useMemo)(() => makeFace(() => workspace || void 0), [makeFace, workspace]);
			const cwd = (0, react.useSyncExternalStore)(subscribeCwd, face.cwd, face.cwd);
			const options = [{ value: "", label: translate("followSession") }];
			const seen = new Set();
			for (const project of Array.isArray(projects.data) ? projects.data : []) {
				const path = project.paths?.find((value) => typeof value === "string" && value.trim());
				if (!path || seen.has(path)) continue;
				seen.add(path);
				options.push({ value: path, label: project.name ? project.name + " · " + path : path });
			}
			if (workspace && !seen.has(workspace)) options.push({ value: workspace, label: workspace });
			const selector = (0, react_jsx_runtime.jsx)(FilterSelect, {
				label: translate("workspace"), value: workspace, options, onChange: setWorkspace
			});
			// Remount scoped state (including an open detail) before painting a different workspace.
			return (0, react_jsx_runtime.jsx)(WorkspacePanel, {
				translate, face, cwd, workspace, selector, tab, setTab, refreshToken, refresh,
				directoryError: projects.status === "error" ? projects.error : void 0
			}, JSON.stringify([workspace, cwd]));
		}
		function SharedInjectionCount({ face, refreshToken, translate }) {
			const preview = useApi(face, "context.preview", void 0, refreshToken);
			if (preview.status !== "ready" || !preview.data) return null;
			const records = preview.data.text.split("\n### Digests\n", 1)[0];
			const count = (records.match(/^- (?:📌 )?\[shared\] \[/gmu) ?? []).length;
			return (0, react_jsx_runtime.jsx)("span", {
				className: "dshh-muted dshh-small",
				children: translate("sharedInjectionCount", { count })
			});
		}
		function WorkspacePanel({ translate, face, cwd, workspace, selector, tab, setTab, refreshToken, refresh, directoryError }) {
			const [selected, setSelected] = (0, react.useState)(void 0);
			const [shard, setShard] = (0, react.useState)("all");
			const overview = useApi(face, "overview.get", void 0, refreshToken);
			const files = workspace ? overview.data?.workspaceFiles : void 0;
			const openMemory = (0, react.useCallback)((id, scope) => {
				setSelected({ id, shard: scope === "shared" ? scope : void 0 });
				setTab("memories");
			}, []);
			const openShard = (0, react.useCallback)((next) => {
				setShard(next);
				setSelected(void 0);
				setTab("memories");
			}, []);
			const selectTab = (0, react.useCallback)((id) => {
				setSelected(void 0);
				setTab(id);
			}, []);
			const tabs = TABS.map((spec) => ({
				id: spec.id,
				label: translate(spec.key),
				badge: spec.id === "memories" && overview.data?.totals ? String(overview.data.totals.records) : void 0
			}));
			const body = (() => {
				if (selected) return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(DetailView, {
					face,
					t: translate,
					refreshToken,
					id: selected.id,
					shard: selected.shard,
					onBack: () => setSelected(void 0),
					onOpenMemory: openMemory
				});
				if (tab === "memories") return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(MemoriesView, {
					face,
					t: translate,
					refreshToken,
					shard,
					onShardChange: setShard,
					shards: overview.data?.shards,
					onOpenMemory: openMemory
				});
				if (tab === "index") return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(IndexView, {
					face,
					t: translate,
					refreshToken,
					shard,
					onShardChange: setShard,
					shards: overview.data?.shards
				});
				if (tab === "context") return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(ContextView, {
					face,
					t: translate,
					refreshToken,
					onOpenMemory: openMemory
				});
				return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(OverviewView, {
					t: translate,
					overview,
					onOpenShard: openShard,
					onOpenMemory: openMemory,
					onOpenIndex: () => selectTab("index"),
					onOpenContext: () => selectTab("context"),
                    onDreamUndo: (batch,key)=>face.request("dream.undo",{}, {batch,key})
				});
			})();
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "dshh-panel",
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("header", {
						className: "dshh-header",
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							className: "dshh-header-main",
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("h2", {
								className: "dshh-title",
								children: translate("title")
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
								className: "dshh-subtitle",
								children: translate("subtitle")
							}), (0, react_jsx_runtime.jsxs)("div", {
								className: "dshh-workspace-picker",
								children: [selector, files ? (0, react_jsx_runtime.jsx)("span", {
									className: "dshh-workspace-files dshh-muted dshh-small",
									children: translate("workspaceFiles", { count: files.count, bytes: formatBytes(files.bytes, 1) })
								}) : null, cwd ? (0, react_jsx_runtime.jsx)(SharedInjectionCount, { face, refreshToken, translate }) : null]
							}), directoryError ? (0, react_jsx_runtime.jsx)("div", {
								className: "dshh-error", role: "status", children: directoryError
							}) : null]
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							className: "dshh-header-actions",
							children: [cwd ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								className: "dshh-cwd dshh-mono dshh-small",
								title: cwd,
								children: truncate(cwd, 40)
							}) : null, /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
								type: "button",
								className: "dshh-btn",
								onClick: refresh,
								disabled: !face,
								children: translate("refresh")
							})]
						})]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)(Tabs, {
						items: tabs,
						active: tab,
						onChange: selectTab
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						className: "dshh-body",
						children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(PanelErrorBoundary, {
							title: translate("error"),
							retryLabel: translate("retry"),
							children: body
						})
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("footer", {
						className: "dshh-footer dshh-muted dshh-small",
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: `HarnMem · ${translate("readOnly")}` }), overview.data ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: `${translate("generatedAtLabel")} ${absoluteTime(overview.data.generatedAt)}` }) : null]
					})
				]
			});
		}
		// src/client/face.ts
		/** Raised for transport or `{ok:false}` responses; message is user-presentable. */
		var MemoryApiError = class extends Error {
			status;
			constructor(message, status) {
				super(message);
				this.status = status;
				this.name = "MemoryApiError";
			}
		};
		/**
		* Builds the fetch bridge bound to the plugin's context.
		* @param getCwd resolves the working directory of the session shown in the panel;
		*   the host falls back to its most recent session when omitted.
		*/
		function createFace(getCwd) {
			async function request(route, query = {}, input) {
				const base = typeof window !== "undefined" && window.location ? window.location.origin : "http://localhost";
				const url = new URL(`/api/harnmem/${route}`, base);
				const cwd = route === "projects.all" ? void 0 : getCwd();
				if (cwd) url.searchParams.set("cwd", cwd);
				for (const [key, value] of Object.entries(query)) if (value !== void 0 && value !== "") url.searchParams.set(key, String(value));
				let response;
				try {
					response = await fetch(url.toString(), input===undefined ? {headers:{accept:'application/json'}} : {
                        method:'POST',headers:{accept:'application/json','content-type':'application/json','x-harnmem-action':'dream-undo'},body:JSON.stringify(input)
                    });
				} catch (error) {
					throw new MemoryApiError(error instanceof Error ? error.message : String(error));
				}
				let body;
				try {
					body = await response.json();
				} catch {
					throw new MemoryApiError(`Unexpected response (HTTP ${response.status})`, response.status);
				}
				if (!response.ok || !body?.ok) throw new MemoryApiError(body?.error ?? `Request failed (HTTP ${response.status})`, response.status);
				return body.data;
			}
			return {
				request,
				cwd: getCwd
			};
		}
		// src/client/locales.ts
		/** Locale namespace and dictionary for the memory browser panel. */
		const NS = "harnmem";
		/** Panel id: the `sidebar.panellist` registration id and the `main` keyed slot key. */
		const PANEL_ID = "harnmem";
		const dictionaries = {
			zh: {
				panel: "记忆",
				title: "记忆浏览器",
				subtitle: "只读视图 · HarnMem",
				workspace: "工作区",
				followSession: "跟随当前会话",
				shared: "共享",
				sharedInjectionCount: "另有 {count} 条共享记忆参与注入（预览）",
				workspaceFiles: "工作区文件（含 MEMORY.md 索引）：{count} 个 · {bytes}",
				loading: "加载中…",
				error: "加载失败",
				retry: "重试",
				refresh: "刷新",
				empty: "没有记忆",
				counts: "共 {total} 条 · 活跃 {active}",
				home: "存储位置",
				project: "当前项目",
				noProject: "未关联项目",
				tabOverview: "概览",
				tabMemories: "记忆",
				tabIndex: "索引原文",
				tabContext: "注入预览",
				totals: "总量",
				records: "记录",
				active: "活跃",
				superseded: "已替代",
				archived: "已归档",
				pinned: "置顶",
				bytes: "体积",
				tokens: "Token",
				shards: "分片",
				projects: "项目",
				trash: "回收站",
				digests: "摘要",
				byType: "按类型",
				byStatus: "按状态",
				byHarness: "按来源",
				budget: "注入预算",
				injectTokens: "注入 Token 上限",
				hotEntries: "热条目",
				maxPinned: "置顶上限",
				indexHealth: "索引健康",
				seq: "序列",
				stale: "索引落后",
				fresh: "索引最新",
				manifest: "清单",
				indexBytes: "索引体积",
				files: "文件",
				issues: "告警",
				fileErrors: "解析失败",
				health: "健康", timings: "本进程耗时", searchP50: "检索 P50", searchP95: "检索 P95",
                indexCold: "最近分片冷加载", indexRebuild: "最近分片重建",
				overBudget: "超出预算",
				duplicateCandidates: "重复候选",
				orphans: "孤儿引用",
				lastConsolidate: "上次合并",
				extraction: "提取队列",
				pending: "待处理",
				failed: "失败",
				skipReasons: "跳过原因",
				shardTable: "分片明细",
				shardName: "分片",
				shardScope: "范围",
				shardTotal: "记录",
				shardActive: "活跃",
				shardUpdated: "更新",
				projectPaths: "路径",
				projectShards: "分片",
				noIssues: "无告警",
				filterShard: "分片",
				filterType: "类型",
				filterStatus: "状态",
				all: "全部",
				search: "搜索",
				searchPlaceholder: "搜索标题 / 描述 / 标签",
				noMatch: "没有匹配的记忆",
				typeUser: "用户",
				typeFeedback: "反馈",
				typeProject: "项目",
				typeReference: "参考",
				statusActive: "活跃",
				statusSuperseded: "已替代",
				statusArchived: "归档",
				statusDropped: "已丢弃",
				importance: "重要度",
				updated: "更新",
				created: "创建",
				usedCount: "使用次数",
				lastUsed: "最近使用",
				showInactive: "含归档/已替代",
				loadedRows: "已加载 {shown} / {total}",
				back: "返回",
				detailTitle: "记忆明细",
				content: "正文",
				raw: "原文",
				frontmatter: "元数据",
				tags: "标签",
				entities: "实体",
				links: "链接",
				backlinks: "被引用",
				supersedes: "替代了",
				supersededBy: "被替代为",
				history: "历史版本",
				id: "ID",
				scope: "范围",
				status: "状态",
				type: "类型",
				category: "分类",
				harness: "来源",
				filePath: "文件",
				confidence: "置信度",
				validFrom: "生效",
				validTo: "失效",
				evidence: "证据",
				none: "无",
				notFound: "未找到该记忆，可能已被删除或移动",
				indexTitle: "索引原文",
				parts: "分片部分",
				generatedAt: "生成于",
				copy: "复制",
				copied: "已复制",
				emptyIndex: "索引为空",
				sharedIndexHint: "由活跃共享记忆生成的只读索引",
				indexHint: "MEMORY.md 原文，只读展示",
				contextTitle: "注入预览",
				budgetUsed: "预算使用",
				tokensEstimate: "估算 Token",
				contextIds: "注入条目",
				cwd: "工作目录",
				atBudget: "已达预算上限",
				withinBudget: "在预算内",
				contextHint: "会话启动时注入的热索引块",
				emptyContext: "当前项目没有可注入的记忆",
				generatedAtLabel: "生成于",
				close: "关闭",
				detailFromList: "查看明细",
				loadMore: "加载更多",
				justNow: "刚刚",
				timeJustNow: "刚刚",
				timeMinutes: "{count} 分钟前",
				timeHours: "{count} 小时前",
				timeDays: "{count} 天前",
				readOnly: "只读"
			},
			en: {
				panel: "Memory",
				title: "Memory Browser",
				subtitle: "Read-only view · HarnMem",
				workspace: "Workspace",
				followSession: "Follow current session",
				shared: "Shared",
				sharedInjectionCount: "Shared memories in the injection preview: {count}",
				workspaceFiles: "Workspace files (including MEMORY.md indexes): {count} · {bytes}",
				loading: "Loading…",
				error: "Failed to load",
				retry: "Retry",
				refresh: "Refresh",
				empty: "No memories",
				counts: "{total} total · {active} active",
				home: "Store",
				project: "Current project",
				noProject: "No project",
				tabOverview: "Overview",
				tabMemories: "Memories",
				tabIndex: "Index",
				tabContext: "Injection",
				totals: "Totals",
				records: "Records",
				active: "Active",
				superseded: "Superseded",
				archived: "Archived",
				pinned: "Pinned",
				bytes: "Size",
				tokens: "Tokens",
				shards: "Shards",
				projects: "Projects",
				trash: "Trash",
				digests: "Digests",
				byType: "By type",
				byStatus: "By status",
				byHarness: "By harness",
				budget: "Injection budget",
				injectTokens: "Inject token cap",
				hotEntries: "Hot entries",
				maxPinned: "Pinned cap",
				indexHealth: "Index health",
				seq: "Sequence",
				stale: "Index behind",
				fresh: "Up to date",
				manifest: "Manifest",
				indexBytes: "Index size",
				files: "Files",
				issues: "Issues",
				fileErrors: "Parse failures",
				health: "Health", timings: "Process timings", searchP50: "Search P50", searchP95: "Search P95",
                indexCold: "Last shard cold load", indexRebuild: "Last shard rebuild",
				overBudget: "Over budget",
				duplicateCandidates: "Duplicate candidates",
				orphans: "Orphan links",
				lastConsolidate: "Last consolidation",
				extraction: "Extraction queue",
				pending: "Pending",
				failed: "Failed",
				skipReasons: "Skip reasons",
				shardTable: "Shard detail",
				shardName: "Shard",
				shardScope: "Scope",
				shardTotal: "Records",
				shardActive: "Active",
				shardUpdated: "Updated",
				projectPaths: "Paths",
				projectShards: "Shards",
				noIssues: "No issues",
				filterShard: "Shard",
				filterType: "Type",
				filterStatus: "Status",
				all: "All",
				search: "Search",
				searchPlaceholder: "Search title / description / tags",
				noMatch: "No matching memories",
				typeUser: "User",
				typeFeedback: "Feedback",
				typeProject: "Project",
				typeReference: "Reference",
				statusActive: "Active",
				statusSuperseded: "Superseded",
				statusArchived: "Archived",
				statusDropped: "Dropped",
				importance: "Importance",
				updated: "Updated",
				created: "Created",
				usedCount: "Usage",
				lastUsed: "Last used",
				showInactive: "Include archived/superseded",
				loadedRows: "Showing {shown} / {total}",
				back: "Back",
				detailTitle: "Memory detail",
				content: "Body",
				raw: "Raw",
				frontmatter: "Metadata",
				tags: "Tags",
				entities: "Entities",
				links: "Links",
				backlinks: "Referenced by",
				supersedes: "Supersedes",
				supersededBy: "Superseded by",
				history: "History",
				id: "ID",
				scope: "Scope",
				status: "Status",
				type: "Type",
				category: "Category",
				harness: "Harness",
				filePath: "File",
				confidence: "Confidence",
				validFrom: "Valid from",
				validTo: "Valid to",
				evidence: "Evidence",
				none: "None",
				notFound: "Memory not found — it may have been deleted or moved",
				indexTitle: "Index text",
				parts: "Shard parts",
				generatedAt: "Generated at",
				copy: "Copy",
				copied: "Copied",
				emptyIndex: "The index is empty",
				sharedIndexHint: "Read-only index generated from active shared memories",
				indexHint: "Verbatim MEMORY.md content, read-only",
				contextTitle: "Injection preview",
				budgetUsed: "Budget used",
				tokensEstimate: "Estimated tokens",
				contextIds: "Injected entries",
				cwd: "Working directory",
				atBudget: "At budget cap",
				withinBudget: "Within budget",
				contextHint: "Hot-index block injected when a session starts",
				emptyContext: "No injectable memory for this project",
				generatedAtLabel: "Generated at",
				close: "Close",
				detailFromList: "Open detail",
				loadMore: "Load more",
				justNow: "just now",
				timeJustNow: "just now",
				timeMinutes: "{count} min ago",
				timeHours: "{count} h ago",
				timeDays: "{count} d ago",
				readOnly: "Read-only"
			}
		};
		// src/client/panel-icon.tsx
		/**
		* Sidebar entry icon: a symmetrical memory card.
		* Rendered by the sidebar's global panel row (16px expanded, 18px on the rail).
		*/
		function MemoryPanelIcon({ size }) {
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("svg", {
				width: size ?? 16,
				height: size ?? 16,
				viewBox: "0 0 24 24",
				fill: "none",
				stroke: "currentColor",
				strokeWidth: 1.7,
				strokeLinecap: "round",
				strokeLinejoin: "round",
				"aria-hidden": "true",
				focusable: "false",
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("rect", {
						x: "4",
						y: "3.5",
						width: "16",
						height: "17",
						rx: "3"
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("path", { d: "M8 8.5h5" }),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("path", { d: "M8 12h8" }),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("path", { d: "M8 15.5h6" }),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("path", { d: "M15.5 7.2v2.6" })
				]
			});
		}
		// src/client/styles.ts
		/**
		* Panel styles, injected once per document.
		*
		* Uses the DSH theme aliases (`--dsw-alias-*`) so the panel follows the host
		* light/dark theme; falls back to sensible neutral values when an alias is
		* missing. The `data-plugin-css` marker keeps injection idempotent across
		* plugin reloads.
		*/
		const STYLE_ID = "dsh-harnmem-panel";
		const CSS = `
.dshh-panel {
  --dshh-fg: var(--dsw-alias-text-primary, #1f2328);
  --dshh-fg-secondary: var(--dsw-alias-text-secondary, #59636e);
  --dshh-fg-tertiary: var(--dsw-alias-text-tertiary, #6e7781);
  --dshh-border: var(--dsw-alias-border-default, rgba(31, 35, 40, 0.12));
  --dshh-border-strong: var(--dsw-alias-border-strong, rgba(31, 35, 40, 0.24));
  --dshh-surface: var(--dsw-alias-surface-primary, #ffffff);
  --dshh-surface-muted: var(--dsw-alias-surface-secondary, #f6f8fa);
  --dshh-accent: var(--dsw-alias-accent-fg, #0969da);
  --dshh-accent-soft: var(--dsw-alias-accent-bg, rgba(9, 105, 218, 0.1));
  --dshh-danger: var(--dsw-alias-danger-fg, #cf222e);
  --dshh-warn: #9a6700;
  --dshh-success: #1a7f37;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  color: var(--dshh-fg);
  background: var(--dshh-surface);
  font: 13px/1.55 system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
}
@media (prefers-color-scheme: dark) {
  .dshh-panel {
    --dshh-fg: var(--dsw-alias-text-primary, #e6edf3);
    --dshh-fg-secondary: var(--dsw-alias-text-secondary, #9da7b3);
    --dshh-fg-tertiary: var(--dsw-alias-text-tertiary, #7d8590);
    --dshh-border: var(--dsw-alias-border-default, rgba(240, 246, 252, 0.14));
    --dshh-border-strong: var(--dsw-alias-border-strong, rgba(240, 246, 252, 0.28));
    --dshh-surface: var(--dsw-alias-surface-primary, #0d1117);
    --dshh-surface-muted: var(--dsw-alias-surface-secondary, #161b22);
    --dshh-accent: var(--dsw-alias-accent-fg, #4493f8);
    --dshh-accent-soft: var(--dsw-alias-accent-bg, rgba(68, 147, 248, 0.16));
    --dshh-danger: var(--dsw-alias-danger-fg, #f85149);
    --dshh-warn: #d29922;
    --dshh-success: #3fb950;
  }
}

/* ---------------------------------------------------------------- chrome */
.dshh-header {
  display: flex;
  flex: 0 0 auto;
  align-items: flex-start;
  gap: 12px;
  padding: 14px 18px 10px;
  border-bottom: 1px solid var(--dshh-border);
}
.dshh-header-main { min-width: 0; flex: 1 1 auto; }
.dshh-workspace-picker { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 10px; }
.dshh-header-main .dshh-filter { max-width: 100%; margin-top: 4px; }
.dshh-header-main .dshh-select { max-width: 100%; min-width: 0; }
.dshh-title { font-size: 15px; font-weight: 600; margin: 0; line-height: 1.3; }
.dshh-subtitle { color: var(--dshh-fg-secondary); font-size: 12px; }
.dshh-header-actions { display: flex; align-items: center; gap: 8px; flex: 0 0 auto; }
.dshh-cwd {
  max-width: 40ch;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dshh-fg-tertiary);
}
.dshh-body { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 14px 18px 20px; }
.dshh-footer {
  display: flex;
  flex: 0 0 auto;
  justify-content: space-between;
  gap: 12px;
  padding: 6px 18px;
  border-top: 1px solid var(--dshh-border);
}

/* ------------------------------------------------------------------ tabs */
.dshh-tabs {
  display: flex;
  flex: 0 0 auto;
  gap: 2px;
  padding: 0 12px;
  border-bottom: 1px solid var(--dshh-border);
  overflow-x: auto;
}
.dshh-tab {
  appearance: none;
  font: inherit;
  color: var(--dshh-fg-secondary);
  background: transparent;
  border: 0;
  border-bottom: 2px solid transparent;
  padding: 8px 10px;
  cursor: pointer;
  white-space: nowrap;
}
.dshh-tab:hover { color: var(--dshh-fg); }
.dshh-tab-active { color: var(--dshh-fg); border-bottom-color: var(--dshh-accent); font-weight: 600; }
.dshh-tab-badge {
  margin-left: 6px;
  padding: 0 6px;
  border-radius: 9px;
  background: var(--dshh-surface-muted);
  border: 1px solid var(--dshh-border);
  font-size: 11px;
  font-weight: 500;
}

/* -------------------------------------------------------------- sections */
.dshh-section { margin-bottom: 18px; }
.dshh-section-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 8px; }
.dshh-section-title { margin: 0; font-size: 13px; font-weight: 600; }
.dshh-section-extra { flex: 0 0 auto; }

/* ----------------------------------------------------------------- stats */
.dshh-stat-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(118px, 1fr));
  gap: 8px;
}
.dshh-stat {
  border: 1px solid var(--dshh-border);
  border-radius: 8px;
  padding: 8px 10px;
  background: var(--dshh-surface-muted);
  min-width: 0;
}
.dshh-stat-clickable { font: inherit; color: inherit; text-align: left; cursor: pointer; }
.dshh-stat-clickable:hover { border-color: var(--dshh-accent); }
.dshh-stat-label { color: var(--dshh-fg-secondary); font-size: 12px; }
.dshh-stat-value { font-size: 17px; font-weight: 650; line-height: 1.25; overflow-wrap: anywhere; }
.dshh-stat-hint { color: var(--dshh-fg-tertiary); font-size: 11px; }
.dshh-stat-success .dshh-stat-value { color: var(--dshh-success); }
.dshh-stat-warn .dshh-stat-value { color: var(--dshh-warn); }
.dshh-stat-danger .dshh-stat-value { color: var(--dshh-danger); }
.dshh-stat-accent .dshh-stat-value { color: var(--dshh-accent); }

/* ----------------------------------------------------------------- meter */
.dshh-meter { margin-bottom: 12px; }
.dshh-meter-head { display: flex; justify-content: space-between; gap: 12px; font-size: 12px; margin-bottom: 4px; }
.dshh-meter-track { height: 6px; border-radius: 3px; background: var(--dshh-surface-muted); border: 1px solid var(--dshh-border); overflow: hidden; }
.dshh-meter-bar { height: 100%; background: var(--dshh-accent); }
.dshh-meter-bar-over { background: var(--dshh-warn); }

/* ----------------------------------------------------------------- badges */
.dshh-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 0 7px;
  border-radius: 999px;
  border: 1px solid var(--dshh-border);
  background: var(--dshh-surface-muted);
  color: var(--dshh-fg-secondary);
  font-size: 11px;
  line-height: 18px;
  white-space: nowrap;
}
.dshh-badge-accent { color: var(--dshh-accent); border-color: var(--dshh-accent); background: var(--dshh-accent-soft); }
.dshh-badge-success { color: var(--dshh-success); border-color: var(--dshh-success); }
.dshh-badge-warn { color: var(--dshh-warn); border-color: var(--dshh-warn); }
.dshh-badge-danger { color: var(--dshh-danger); border-color: var(--dshh-danger); }

/* ----------------------------------------------------------------- cards */
.dshh-card {
  border: 1px solid var(--dshh-border);
  border-radius: 8px;
  padding: 10px 12px;
  background: var(--dshh-surface-muted);
}
.dshh-chip-grid { display: flex; flex-wrap: wrap; gap: 6px; }
.dshh-chips { display: inline-flex; flex-wrap: wrap; gap: 6px; }
.dshh-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  padding: 1px 8px;
  border-radius: 6px;
  border: 1px solid var(--dshh-border);
  background: var(--dshh-surface-muted);
  font-size: 12px;
}
.dshh-chip-button { font: inherit; color: var(--dshh-accent); cursor: pointer; }
.dshh-chip-button:hover { border-color: var(--dshh-accent); }
.dshh-chip-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* ------------------------------------------------------------ key/value */
.dshh-kv { margin: 0; display: grid; grid-template-columns: minmax(96px, 34%) 1fr; gap: 2px 14px; }
.dshh-kv-row { display: contents; }
.dshh-kv-key { color: var(--dshh-fg-secondary); font-size: 12px; padding: 2px 0; }
.dshh-kv-value { margin: 0; padding: 2px 0; overflow-wrap: anywhere; }

/* ---------------------------------------------------------------- tables */
.dshh-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.dshh-table th {
  text-align: left;
  color: var(--dshh-fg-secondary);
  font-weight: 500;
  padding: 4px 8px;
  border-bottom: 1px solid var(--dshh-border);
  white-space: nowrap;
}
.dshh-table td { padding: 6px 8px; border-bottom: 1px solid var(--dshh-border); vertical-align: top; }
.dshh-table tr:last-child td { border-bottom: 0; }

/* ----------------------------------------------------------------- lists */
.dshh-rows { display: flex; flex-direction: column; gap: 6px; }
.dshh-row {
  font: inherit;
  color: inherit;
  text-align: left;
  width: 100%;
  display: block;
  border: 1px solid var(--dshh-border);
  border-radius: 8px;
  background: var(--dshh-surface);
  padding: 8px 10px;
  cursor: pointer;
}
.dshh-row:hover { border-color: var(--dshh-accent); }
.dshh-row-head { display: flex; gap: 8px; align-items: baseline; justify-content: space-between; }
.dshh-row-title { font-weight: 600; overflow-wrap: anywhere; }
.dshh-row-badges { display: inline-flex; flex-wrap: wrap; gap: 4px; flex: 0 0 auto; }
.dshh-row-desc { color: var(--dshh-fg-secondary); margin: 3px 0; overflow-wrap: anywhere; }
.dshh-row-meta { display: flex; flex-wrap: wrap; gap: 10px; font-size: 11px; }

/* --------------------------------------------------------------- toolbar */
.dshh-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 10px;
  margin-bottom: 10px;
}
.dshh-toolbar-meta { font-size: 12px; }
.dshh-filter { display: inline-flex; flex-direction: column; gap: 2px; font-size: 12px; }
.dshh-filter-label { color: var(--dshh-fg-secondary); }
.dshh-filter-grow { flex: 1 1 180px; min-width: 140px; }
.dshh-select, .dshh-input {
  font: inherit;
  color: var(--dshh-fg);
  background: var(--dshh-surface);
  border: 1px solid var(--dshh-border);
  border-radius: 6px;
  padding: 3px 8px;
  min-height: 26px;
}
.dshh-input { width: 100%; }
.dshh-select:focus, .dshh-input:focus { outline: 2px solid var(--dshh-accent-soft); border-color: var(--dshh-accent); }
.dshh-list-meta { margin-bottom: 8px; font-size: 12px; }

/* ---------------------------------------------------------------- states */
.dshh-state { padding: 18px 4px; }
.dshh-state-title { font-weight: 600; margin-bottom: 4px; }
.dshh-loading-state { display: flex; flex-direction: column; gap: 8px; }
.dshh-skeleton {
  height: 12px;
  border-radius: 6px;
  background: linear-gradient(90deg, var(--dshh-surface-muted), var(--dshh-border), var(--dshh-surface-muted));
  background-size: 200% 100%;
  animation: dshh-shimmer 1.4s ease-in-out infinite;
}
.dshh-skeleton-title { height: 18px; width: 42%; }
.dshh-skeleton-short { width: 66%; }
@keyframes dshh-shimmer {
  0% { background-position: 100% 0; }
  100% { background-position: -100% 0; }
}
@media (prefers-reduced-motion: reduce) {
  .dshh-skeleton { animation: none; }
}

/* ----------------------------------------------------------------- misc */
.dshh-muted { color: var(--dshh-fg-secondary); }
.dshh-small { font-size: 12px; }
.dshh-mono { font-family: ui-monospace, SFMono-Regular, "Cascadia Code", Consolas, monospace; font-size: 12px; }
.dshh-error { color: var(--dshh-danger); white-space: pre-wrap; margin: 0 0 8px; }
.dshh-btn {
  font: inherit;
  color: var(--dshh-fg);
  background: var(--dshh-surface);
  border: 1px solid var(--dshh-border);
  border-radius: 6px;
  padding: 2px 10px;
  cursor: pointer;
}
.dshh-btn:hover:not(:disabled) { border-color: var(--dshh-accent); color: var(--dshh-accent); }
.dshh-btn:disabled { opacity: 0.5; cursor: default; }
.dshh-btn-small { padding: 1px 8px; font-size: 12px; }
.dshh-link-button {
  font: inherit;
  color: var(--dshh-accent);
  background: none;
  border: 0;
  padding: 0;
  cursor: pointer;
  text-align: left;
}
.dshh-link-button:hover { text-decoration: underline; }
.dshh-link { color: var(--dshh-accent); }
.dshh-details { margin-top: 6px; }
.dshh-details summary { cursor: pointer; color: var(--dshh-fg-secondary); font-size: 12px; }
.dshh-pre {
  margin: 8px 0 0;
  padding: 10px 12px;
  border: 1px solid var(--dshh-border);
  border-radius: 8px;
  background: var(--dshh-surface-muted);
  font-family: ui-monospace, SFMono-Regular, "Cascadia Code", Consolas, monospace;
  font-size: 12px;
  line-height: 1.5;
  overflow: auto;
  max-height: 52vh;
  white-space: pre;
}
.dshh-pre-wrap { white-space: pre-wrap; overflow-wrap: anywhere; }

/* ---------------------------------------------------------------- detail */
.dshh-detail-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 10px; }
.dshh-detail-title { margin: 0 0 6px; font-size: 16px; font-weight: 650; overflow-wrap: anywhere; }
.dshh-detail-body { border: 1px solid var(--dshh-border); border-radius: 8px; padding: 10px 12px; background: var(--dshh-surface-muted); }

/* --------------------------------------------------------------- projects */
.dshh-project-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 8px; }
.dshh-project-head { display: flex; align-items: center; gap: 8px; justify-content: space-between; }
.dshh-project-name { font-weight: 600; }
.dshh-project-paths { display: flex; flex-direction: column; gap: 1px; margin: 4px 0; }
.dshh-project-meta { margin-top: 2px; }

/* ---------------------------------------------------------------- issues */
.dshh-issue-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.dshh-issue { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; }
.dshh-issue-code { color: var(--dshh-fg-secondary); }

/* -------------------------------------------------------------- markdown */
.dshh-md { font-size: 13px; line-height: 1.6; overflow-wrap: anywhere; }
.dshh-md > :first-child { margin-top: 0; }
.dshh-md-heading { margin: 14px 0 6px; font-size: 14px; font-weight: 650; }
.dshh-md-p { margin: 6px 0; }
.dshh-md-list { margin: 6px 0; padding-left: 20px; }
.dshh-md-list li { margin: 2px 0; }
.dshh-md-code {
  font-family: ui-monospace, SFMono-Regular, "Cascadia Code", Consolas, monospace;
  font-size: 0.92em;
  background: var(--dshh-surface);
  border: 1px solid var(--dshh-border);
  border-radius: 4px;
  padding: 0 4px;
}
.dshh-md-pre {
  margin: 8px 0;
  padding: 10px 12px;
  border: 1px solid var(--dshh-border);
  border-radius: 8px;
  background: var(--dshh-surface);
  overflow: auto;
  font-size: 12px;
}
.dshh-md-quote {
  margin: 8px 0;
  padding: 2px 12px;
  border-left: 3px solid var(--dshh-border-strong);
  color: var(--dshh-fg-secondary);
}
.dshh-md-hr { border: 0; border-top: 1px solid var(--dshh-border); margin: 12px 0; }
.dshh-md-table { width: 100%; border-collapse: collapse; font-size: 12px; margin: 8px 0; }
.dshh-md-table th, .dshh-md-table td { border: 1px solid var(--dshh-border); padding: 4px 6px; text-align: left; vertical-align: top; }
.dshh-md-table th { background: var(--dshh-surface); font-weight: 600; }
.dshh-md-wikilink {
  color: var(--dshh-accent);
  border-bottom: 1px dotted var(--dshh-accent);
  padding: 0 1px;
}
`;
		/** Injects the panel stylesheet once; safe to call on every plugin load. */
		function injectPanelStyles() {
			if (typeof document === "undefined") return;
			if (document.querySelector(`style[data-plugin-css="${STYLE_ID}"]`)) return;
			const tag = document.createElement("style");
			tag.dataset.plugin = "dsh-harnmem";
			tag.dataset.pluginCss = STYLE_ID;
			tag.textContent = CSS;
			document.head.appendChild(tag);
		}
		// src/client/index.ts
		/** Plugin id: must match the `id` handed to `window.__ModuleLoader__.load`. */
		const name = "dsh-harnmem";
		/** Client-side service dependencies (package ids, resolved by the web loader). */
		const inject = [
			"slots",
			"locale",
			"sessions"
		];
		/**
		* Registers the sidebar entry and the main panel.
		*
		* A `sidebar.panellist` row and a `main` keyed entry are two halves of one
		* panel: the row's `id` is the layout's `MainPanelId`, so both registrations
		* must use the same value or selecting the row throws.
		*/
		function apply(ctx) {
			injectPanelStyles();
			ctx.effect?.(() => ctx.locale.register(NS, dictionaries), "dsh-harnmem: locale");
			const t = ctx.locale.bind(NS);
			const makeFace = (selectedCwd) => createFace(() => selectedCwd() ?? activeCwd(ctx));
			const subscribeCwd = (notify) => {
				const sessions = ctx.get("sessions");
				const store = sessions?.list?.subscribe ? sessions.list : sessions;
				return store?.subscribe?.(notify) ?? (() => {});
			};
			ctx.slots.inject("main", () => ctx.slots.register({
				name: "main",
				key: PANEL_ID,
				locale: NS,
				inject: () => ({ makeFace, subscribeCwd })
			}, MemoryPanel));
			ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({
				name: "sidebar.panellist",
				id: PANEL_ID,
				order: 60,
				label: () => t("panel"),
				locale: NS
			}, MemoryPanelIcon));
		}
		exports.ContextView = ContextView;
		exports.DetailView = DetailView;
		exports.IndexView = IndexView;
		exports.Markdown = Markdown;
		exports.MemoriesView = MemoriesView;
		exports.OverviewView = OverviewView;
		exports.PanelErrorBoundary = PanelErrorBoundary;
		exports.PanelErrorFallback = PanelErrorFallback;
		exports.apply = apply;
		exports.errorMessage = errorMessage;
		exports.inject = inject;
		exports.name = name;
		return module.exports;
	}
});
