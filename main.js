/*
 * 任务状态图例（task-status-legend）
 *
 * 在设置页集中管理任务状态（`- [x]` 方括号里的那个字符）：
 *   - 扫描全库实际用到的状态字符，自行命名、配色、配图标；
 *   - 编辑点击复选框时的循环顺序，并把颜色 / 图标应用到笔记渲染；
 *   - 右键菜单可把列表行直接改成任意状态。
 * 纯 CommonJS，无需构建。界面中英双语：Obsidian 设成中文时显示中文，其它语言一律英文。
 */
"use strict";

const {
	FuzzySuggestModal,
	MarkdownView,
	Modal,
	Notice,
	Platform,
	Plugin,
	PluginSettingTab,
	Setting,
	TFile,
	debounce,
	getIcon,
	getIconIds,
	setIcon,
	getLanguage,
} = require("obsidian");

/* ================================================================== */
/* 界面语言                                                            */
/* ================================================================== */

/* getLanguage() 是 1.8.7 起的公开 API；更早的版本退回 i18next / moment 的语言。
   界面文字一律写成 tr("中文", "English")，两种语言放在一起，改的时候一起改。 */
const LANG = (() => {
	try {
		const l =
			(typeof getLanguage === "function" && getLanguage()) ||
			(window.i18next && window.i18next.language) ||
			(window.moment && window.moment.locale()) ||
			"en";
		return String(l).toLowerCase().startsWith("zh") ? "zh" : "en";
	} catch {
		return "en";
	}
})();

const tr = (zh, en) => (LANG === "zh" ? zh : en);

/* ================================================================== */
/* 常量与小工具                                                        */
/* ================================================================== */

const TAG = "[task-status-legend]";

/* 匹配任务行：支持缩进、引用块前缀、无序和有序列表 */
const TASK_RE = /^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+\[)(.)(\])/;

/* 匹配列表行（普通列表或任务行都算）：捕获列表前缀和正文 */
const LIST_RE = /^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+)(.*)$/;

/* 匹配代码块围栏，用来在计数时跳过代码块内容 */
const FENCE_RE = /^\s*(?:>\s*)*(`{3,}|~{3,})/;

const SORT_KEYS = ["count", "status", "cycle"];
const BOOL_KEYS = ["clickToCycle", "autoScan", "applyStyles", "colorText"];

/* 未完成态在源码里是空格，渲染层有时会写成空字符串，两种都要还原 */
const EMPTY_TASKS = [" ", ""];

/* 每扫描这么多文件就让出一次主线程，避免大库卡住界面 */
const SCAN_CHUNK = 200;

function defaultSettings() {
	return {
		statuses: {}, // { [字符]: { name, color, icon, strike } }
		known: [], // 上次扫描发现过的状态字符，启动时无需重扫即可上样式
		cycle: [" ", "x"], // 点击复选框时的循环顺序
		clickToCycle: true,
		autoScan: false, // 索引变化后自动重扫，默认关闭以免拖慢启动
		sortBy: "count", // count | status | cycle
		applyStyles: true,
		colorText: false,
		excludeFolders: "",
	};
}

const isChar = (c) => typeof c === "string" && c.length === 1;

/* 过滤掉非单字符和重复项：循环里混进重复字符时 indexOf 只会命中第一个，
   排在后面的那一份永远轮不到，看起来就像"跳过了某个状态" */
const uniqChars = (arr) => Array.from(new Set(Array.isArray(arr) ? arr.filter(isChar) : []));

/* 空格在界面上要看得见 */
const shown = (ch) => (ch === " " ? "␣" : ch);

const warn = (msg, e) => console.error(`${TAG} ${msg}`, e);

const sleep = (ms) => new Promise((r) => window.setTimeout(r, ms));

/**
 * 按设置生成的样式（每个状态的颜色、图标）放进 constructable stylesheet，
 * 挂到各窗口的 adoptedStyleSheets，不往页面插 <style>。
 * 弹出窗口有自己的 document，各挂一份；样式表必须用该窗口自己的构造函数创建。
 */
class WindowSheets {
	constructor() {
		this.css = "";
		this.sheets = new Map();
	}

	attach(doc) {
		const win = doc && doc.defaultView;
		if (!win || this.sheets.has(doc) || !("adoptedStyleSheets" in doc)) return;
		const sheet = new win.CSSStyleSheet();
		sheet.replaceSync(this.css);
		doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet];
		this.sheets.set(doc, sheet);
	}

	detach(doc) {
		const sheet = this.sheets.get(doc);
		if (!sheet) return;
		doc.adoptedStyleSheets = doc.adoptedStyleSheets.filter((s) => s !== sheet);
		this.sheets.delete(doc);
	}

	detachAll() {
		for (const doc of Array.from(this.sheets.keys())) this.detach(doc);
	}

	set(css) {
		this.css = css;
		for (const sheet of this.sheets.values()) sheet.replaceSync(css);
	}
}

/* ---------- CSS 选择器组装 ---------- */

const boxSelectors = (v) => [
	`input[type="checkbox"][data-task=${v}]`,
	`li[data-task=${v}] > input[type="checkbox"]`,
	`li[data-task=${v}] > p > input[type="checkbox"]`,
	`.HyperMD-task-line[data-task=${v}] > input[type="checkbox"]`,
];

const lineSelectors = (v) => [`li.task-list-item[data-task=${v}]`, `.HyperMD-task-line[data-task=${v}]`];

const cssRule = (selectors, decls) => selectors.join(",\n") + " {\n" + decls.map((d) => "\t" + d).join("\n") + "\n}";

/* ================================================================== */
/* 主插件                                                              */
/* ================================================================== */

class TaskStatusPlugin extends Plugin {
	async onload() {
		/*
		 * 启动阶段只做最轻的事：读配置、上样式、挂点击拦截和设置页。
		 * 扫描、命令、右键菜单推迟到界面就绪之后；任何异常都被就地吞掉，
		 * 确保本插件无论如何都不会影响 Obsidian 加载其他插件。
		 */
		this.settings = defaultSettings();
		this.statusData = [];
		this.scanPromise = null;
		this.scanned = false;
		this.ready = false;
		this.pendingSave = false;
		this.ownedBoxes = new WeakMap(); // 阅读视图里已接管的复选框 → { el, ctx, index }
		this.boundDocs = new WeakSet(); // 已挂过监听的 document，防止重复绑定
		this.iconUriCache = new Map(); // 图标 id → data URI，避免每次生成样式都重新序列化
		this.pendingHit = null; // mousedown 时解析好的任务，click 阶段直接复用

		/*
		 * 所有原生监听都挂在这个 signal 上，插件卸载时一次性摘干净。
		 * 尤其是阅读视图里挂在复选框上的那些：不摘的话插件禁用后，
		 * 已经渲染出来的笔记还会继续被接管。
		 */
		this.aborter = new AbortController();
		this.listenerOpts = { capture: true, signal: this.aborter.signal };
		this.register(() => this.aborter.abort());

		try {
			await this.loadSettings();
		} catch (e) {
			warn(tr("读取配置失败，改用默认配置", "Failed to load settings, using defaults"), e);
			this.settings = defaultSettings();
		}

		this.saveSoon = debounce(() => this.flushSave(), 400, true);

		try {
			this.sheets = new WindowSheets();
			this.register(() => this.sheets.detachAll());
			this.refreshStyles();
			this.sheets.attach(this.app.workspace.containerEl.doc);
			this.registerEvent(this.app.workspace.on("window-open", (win) => this.sheets.attach(win.doc)));
			this.registerEvent(this.app.workspace.on("window-close", (win) => this.sheets.detach(win.doc)));
		} catch (e) {
			warn(tr("注入样式失败", "Failed to inject styles"), e);
		}

		try {
			this.addSettingTab(new TaskStatusSettingTab(this.app, this));
		} catch (e) {
			warn(tr("注册设置页失败", "Failed to register the settings tab"), e);
		}

		try {
			this.registerClickCapture();
		} catch (e) {
			warn(tr("注册点击拦截失败", "Failed to register click handling"), e);
		}

		try {
			this.app.workspace.onLayoutReady(() => {
				window.setTimeout(() => {
					try {
						this.setup();
						this.ready = true;
					} catch (e) {
						warn(tr("初始化失败", "Initialization failed"), e);
						new Notice(
							tr(
								"任务状态图例：初始化失败，详情见开发者控制台",
								"Task Status Legend: initialization failed, see the developer console",
							),
						);
					}
				}, 200);
			});
		} catch (e) {
			warn(tr("注册启动回调失败", "Failed to register the startup callback"), e);
		}
	}

	onunload() {
		/* 防抖里还没落盘的改动补写一次 */
		if (this.pendingSave) {
			this.saveData(this.settings).catch((e) =>
				warn(tr("卸载时保存配置失败", "Failed to save settings on unload"), e),
			);
			this.pendingSave = false;
		}
	}

	/*
	 * 点击拦截和后处理器必须在 onload 阶段就挂上：
	 * 等 onLayoutReady 再注册的话，启动时已经渲染好的那篇笔记不会再跑一遍
	 * 后处理器，里面的复选框永远拿不到本插件的监听，点下去只会走 Obsidian
	 * 自带的 [ ]↔[x]，看起来就是"循环没生效"。这几行都很轻，不拖慢启动。
	 */
	registerClickCapture() {
		this.onMouseDownCapture = (evt) => this.onCheckboxMouseDown(evt);
		this.onClickCapture = (evt) => this.onEditorClick(evt);
		this.bindDocument(window.document);

		/* 弹出窗口（笔记拖出主窗口）有自己的 document，得单独挂 */
		this.registerEvent(
			this.app.workspace.on("window-open", (win) => {
				try {
					this.bindDocument(win.win.document);
				} catch (e) {
					warn(tr("弹出窗口挂载失败", "Failed to attach to a pop-out window"), e);
				}
			}),
		);

		this.registerMarkdownPostProcessor((el, ctx) => this.attachReadingHandlers(el, ctx));
	}

	/**
	 * 把两个捕获阶段监听挂到指定 document 上。
	 *
	 * 这里必须用原生 addEventListener 而不是 registerDomEvent：
	 * registerDomEvent 的 capture 参数在部分版本里不会透传，监听会悄悄退化成
	 * 冒泡阶段——等 CodeMirror 的内置勾选跑完才轮到我们，preventDefault 已经
	 * 晚了，表现就是"点击只在 [ ] 和 [x] 之间跳"。卸载由 aborter 负责。
	 */
	bindDocument(doc) {
		if (!doc || this.boundDocs.has(doc)) return;
		this.boundDocs.add(doc);
		doc.addEventListener("mousedown", this.onMouseDownCapture, this.listenerOpts);
		doc.addEventListener("click", this.onClickCapture, this.listenerOpts);
	}

	setup() {
		this.registerCommands();

		/* 编辑器右键菜单：把所在的列表 / 任务行改成指定状态 */
		this.registerEvent(
			this.app.workspace.on("editor-menu", (menu, editor) => {
				try {
					this.buildEditorMenu(menu, editor);
				} catch (e) {
					warn(tr("构建右键菜单失败", "Failed to build the context menu"), e);
				}
			}),
		);

		/*
		 * 启动阶段不做任何全库遍历：样式直接由已保存的配置生成。
		 * 扫描只在打开设置页、或手动执行命令时进行。
		 */
		if (this.settings.autoScan) {
			const scheduleScan = debounce(
				() => this.scan().catch((e) => warn(tr("扫描失败", "Scan failed"), e)),
				5000,
				true,
			);
			this.registerEvent(this.app.metadataCache.on("resolved", () => scheduleScan()));
		}
	}

	registerCommands() {
		this.addCommand({
			id: "cycle-next",
			name: tr("切换到下一个任务状态", "Cycle to next task status"),
			editorCallback: (editor) => this.cycleSelection(editor, 1),
		});

		this.addCommand({
			id: "cycle-prev",
			name: tr("切换到上一个任务状态", "Cycle to previous task status"),
			editorCallback: (editor) => this.cycleSelection(editor, -1),
		});

		this.addCommand({
			id: "pick-status",
			name: tr("选择任务状态…", "Set task status…"),
			editorCallback: (editor) => {
				new StatusPickModal(this.app, this, (ch) => this.setSelection(editor, ch)).open();
			},
		});

		this.addCommand({
			id: "rescan",
			name: tr("重新扫描任务状态", "Rescan task statuses"),
			callback: async () => {
				await this.scan();
				new Notice(
					tr(
						`扫描完成，共 ${this.statusData.length} 种状态`,
						`Scan complete: ${this.statusData.length} statuses`,
					),
				);
			},
		});

		this.addCommand({
			id: "copy-legend-table",
			name: tr("复制图例为 Markdown 表格", "Copy legend as Markdown table"),
			callback: () => this.copyLegendTable(),
		});
	}

	/* ---------------- 配置读写 ---------------- */

	async loadSettings() {
		const saved = await this.loadData();
		const s = Object.assign(defaultSettings(), saved || {});

		/* 存档可能被手改坏，每一项都按类型兜一次底 */
		if (!s.statuses || typeof s.statuses !== "object" || Array.isArray(s.statuses)) {
			s.statuses = {};
		}
		s.known = uniqChars(s.known);
		s.cycle = uniqChars(s.cycle);
		if (s.cycle.length === 0) s.cycle = defaultSettings().cycle;
		if (typeof s.excludeFolders !== "string") s.excludeFolders = "";
		if (!SORT_KEYS.includes(s.sortBy)) s.sortBy = "count";
		for (const k of BOOL_KEYS) s[k] = !!s[k];

		this.settings = s;
	}

	/** 立即落盘（结构性改动用这个） */
	async saveSettings() {
		this.pendingSave = false;
		this.refreshStyles();
		try {
			await this.saveData(this.settings);
		} catch (e) {
			this.pendingSave = true;
			warn(tr("保存配置失败", "Failed to save settings"), e);
		}
	}

	/**
	 * 延迟落盘：样式立刻更新，写盘攒 400 毫秒。
	 * 拖动取色器时 onChange 会连发几十次，每次都写盘会明显卡顿。
	 */
	queueSave() {
		this.pendingSave = true;
		this.refreshStyles();
		this.saveSoon();
	}

	flushSave() {
		if (!this.pendingSave) return;
		this.pendingSave = false;
		this.saveData(this.settings).catch((e) => {
			this.pendingSave = true;
			warn(tr("保存配置失败", "Failed to save settings"), e);
		});
	}

	/* ---------------- 扫描 ---------------- */

	getExcludes() {
		return this.settings.excludeFolders
			.split("\n")
			.map((s) => s.trim().replace(/\/+$/, ""))
			.filter(Boolean);
	}

	isExcluded(path, excludes) {
		return excludes.some((p) => path === p || path.startsWith(p + "/"));
	}

	/** 并发调用共用同一次扫描，避免重复遍历全库 */
	scan() {
		if (!this.scanPromise) {
			this.scanPromise = this.runScan().finally(() => {
				this.scanPromise = null;
			});
		}
		return this.scanPromise;
	}

	async runScan() {
		const excludes = this.getExcludes();
		const map = new Map();
		const files = this.app.vault.getMarkdownFiles();
		const seen = new Set(); // 本文件里出现过的状态，用来算"文件数"

		for (let i = 0; i < files.length; i++) {
			if (i > 0 && i % SCAN_CHUNK === 0) await sleep(0); // 让出主线程

			const file = files[i];
			if (this.isExcluded(file.path, excludes)) continue;
			const cache = this.app.metadataCache.getFileCache(file);
			if (!cache || !cache.listItems) continue;

			seen.clear();
			for (const item of cache.listItems) {
				if (typeof item.task !== "string") continue;
				const ch = item.task === "" ? " " : item.task;
				let g = map.get(ch);
				if (!g) {
					g = { status: ch, count: 0, fileCount: 0 };
					map.set(ch, g);
				}
				g.count++;
				if (!seen.has(ch)) {
					seen.add(ch);
					g.fileCount++;
				}
			}
		}

		this.statusData = Array.from(map.values());
		this.scanned = true;

		/* 记住发现过的状态，下次启动不用扫描也能正确上样式 */
		const known = new Set(this.settings.known);
		const before = known.size;
		for (const g of this.statusData) known.add(g.status);
		if (known.size !== before) {
			this.settings.known = Array.from(known);
			await this.saveSettings();
		} else {
			this.refreshStyles();
		}
	}

	/** 扫描到的 + 用户自建的 + 循环里的，合并成完整列表 */
	allStatuses() {
		const map = new Map();
		for (const g of this.statusData) map.set(g.status, Object.assign({}, g));

		const extra = Object.keys(this.settings.statuses).concat(this.settings.cycle).concat(this.settings.known);
		for (const ch of extra) {
			if (!map.has(ch)) map.set(ch, { status: ch, count: 0, fileCount: 0 });
		}

		const list = Array.from(map.values());
		const by = this.settings.sortBy;
		const cycle = this.settings.cycle;

		list.sort((a, b) => {
			if (by === "cycle") {
				const ia = cycle.indexOf(a.status);
				const ib = cycle.indexOf(b.status);
				if (ia !== -1 || ib !== -1) {
					if (ia === -1) return 1;
					if (ib === -1) return -1;
					return ia - ib;
				}
			}
			if (by === "status") return a.status.localeCompare(b.status);
			return b.count - a.count || a.status.localeCompare(b.status);
		});
		return list;
	}

	/* ---------------- 状态配置读写 ---------------- */

	getMeta(ch) {
		const user = this.settings.statuses[ch] || {};
		return {
			name: typeof user.name === "string" ? user.name : "",
			color: typeof user.color === "string" ? user.color : "",
			icon: typeof user.icon === "string" ? user.icon : "",
			strike: !!user.strike,
		};
	}

	applyMeta(ch, patch) {
		const cur = this.settings.statuses[ch] || {};
		this.settings.statuses[ch] = Object.assign({}, cur, patch);
	}

	async setMeta(ch, patch) {
		this.applyMeta(ch, patch);
		await this.saveSettings();
	}

	/** 高频改动（取色器拖动、输入名称）用这个 */
	setMetaSoon(ch, patch) {
		this.applyMeta(ch, patch);
		this.queueSave();
	}

	/** 清空这个状态的名称和外观配置 */
	async resetMeta(ch) {
		delete this.settings.statuses[ch];
		await this.saveSettings();
	}

	/** 彻底删除一个状态（仅限库里没有实际使用的） */
	async deleteStatus(ch) {
		delete this.settings.statuses[ch];
		this.settings.known = this.settings.known.filter((c) => c !== ch);
		this.settings.cycle = this.settings.cycle.filter((c) => c !== ch);
		if (this.settings.cycle.length === 0) {
			this.settings.cycle = defaultSettings().cycle;
		}
		await this.saveSettings();
	}

	async createStatus(ch, name) {
		this.settings.statuses[ch] = {
			name: name || "",
			color: "",
			icon: "",
			strike: false,
		};
		await this.saveSettings();
	}

	/** 这个字符是不是已经存在（配置过、扫描到过、或在循环里） */
	statusExists(ch) {
		return (
			!!this.settings.statuses[ch] ||
			this.settings.known.includes(ch) ||
			this.settings.cycle.includes(ch) ||
			this.statusData.some((g) => g.status === ch)
		);
	}

	/* ---------------- 循环顺序 ---------------- */

	nextStatus(ch, dir) {
		const cycle = this.settings.cycle;
		if (!cycle.length) return ch === " " ? "x" : " ";
		const i = cycle.indexOf(ch);
		/* 不在循环里的状态（比如 [!]）：正向从头进，反向从尾进 */
		if (i === -1) return dir < 0 ? cycle[cycle.length - 1] : cycle[0];
		const n = (i + (dir < 0 ? -1 : 1) + cycle.length) % cycle.length;
		return cycle[n];
	}

	async moveInCycle(from, to) {
		const arr = this.settings.cycle.slice();
		if (from < 0 || from >= arr.length || to < 0 || to >= arr.length) return false;
		if (from === to) return false;
		arr.splice(to, 0, arr.splice(from, 1)[0]);
		this.settings.cycle = arr;
		await this.saveSettings();
		return true;
	}

	async addToCycle(ch) {
		if (!isChar(ch) || this.settings.cycle.includes(ch)) return false;
		this.settings.cycle = this.settings.cycle.concat(ch);
		await this.saveSettings();
		return true;
	}

	async removeFromCycle(ch) {
		const arr = this.settings.cycle.filter((c) => c !== ch);
		if (arr.length === this.settings.cycle.length) return false;
		if (arr.length === 0) {
			new Notice(tr("循环里至少要保留一个状态", "The cycle must keep at least one status"));
			return false;
		}
		this.settings.cycle = arr;
		await this.saveSettings();
		return true;
	}

	/* ---------------- 改写任务行 ---------------- */

	replaceStatus(line, ch) {
		return line.replace(TASK_RE, (full, a, b, c) => a + ch + c);
	}

	/** 任意列表行 → 指定状态的任务行；不是列表行返回 null */
	lineToStatus(text, ch) {
		if (TASK_RE.test(text)) return this.replaceStatus(text, ch);
		const m = LIST_RE.exec(text);
		if (!m) return null;
		return m[1] + "[" + ch + "] " + m[2];
	}

	/** 任务行 → 普通列表行；已是普通列表行则原样返回，其余返回 null */
	lineToBullet(text) {
		const m = TASK_RE.exec(text);
		if (!m) return LIST_RE.test(text) ? text : null;
		let rest = text.slice(m[0].length);
		if (rest.startsWith(" ")) rest = rest.slice(1);
		return m[1].slice(0, -1) + rest;
	}

	cycleSelection(editor, dir) {
		this.eachSelectedLine(editor, (text) => {
			const m = TASK_RE.exec(text);
			if (!m) return null;
			return this.replaceStatus(text, this.nextStatus(m[2], dir));
		});
	}

	setSelection(editor, ch) {
		this.eachSelectedLine(editor, (text) => (TASK_RE.test(text) ? this.replaceStatus(text, ch) : null));
	}

	/** 右键菜单用：普通列表行也一并转成任务行 */
	setListSelection(editor, ch) {
		this.eachSelectedLine(
			editor,
			(text) => this.lineToStatus(text, ch),
			tr("光标所在行不是列表行", "The current line is not a list item"),
		);
	}

	/** 右键菜单用：把任务行改回普通列表行 */
	clearListSelection(editor) {
		this.eachSelectedLine(
			editor,
			(text) => this.lineToBullet(text),
			tr("光标所在行不是列表行", "The current line is not a list item"),
		);
	}

	/**
	 * 对选区每一行套用 fn。多行改动合并成一次写入，
	 * 撤销时是一步而不是一行一步，编辑器也只重排一次。
	 */
	eachSelectedLine(editor, fn, emptyMsg) {
		const from = editor.getCursor("from").line;
		const to = editor.getCursor("to").line;
		const out = [];
		let matched = 0;
		let changed = false;

		for (let line = from; line <= to; line++) {
			const text = editor.getLine(line);
			const next = fn(text);
			if (next === null || next === undefined) {
				out.push(text);
				continue;
			}
			matched++;
			if (next !== text) changed = true;
			out.push(next);
		}

		if (matched === 0) {
			new Notice(emptyMsg || tr("光标所在行不是任务", "The current line is not a task"));
			return;
		}
		if (!changed) return;

		if (from === to) {
			editor.setLine(from, out[0]);
		} else {
			editor.replaceRange(out.join("\n"), { line: from, ch: 0 }, { line: to, ch: editor.getLine(to).length });
		}
	}

	async processFile(file, fn) {
		if (typeof this.app.vault.process === "function") {
			await this.app.vault.process(file, fn);
		} else {
			const data = await this.app.vault.read(file);
			await this.app.vault.modify(file, fn(data));
		}
	}

	/** 切换文件里某一行的状态，返回切换后的字符（没改动返回 null） */
	async cycleInFile(file, line, dir) {
		let next = null;
		await this.processFile(file, (data) => {
			const lines = data.split("\n");
			const cur = lines[line];
			if (cur === undefined) return data;
			const m = TASK_RE.exec(cur);
			if (!m) return data;
			next = this.nextStatus(m[2], dir);
			lines[line] = this.replaceStatus(cur, next);
			return lines.join("\n");
		});
		return next;
	}

	/* ---------------- 右键菜单 ---------------- */

	buildEditorMenu(menu, editor) {
		const info = this.collectListInfo(editor);
		if (!info.hasList) return;

		let flat = Platform.isPhone; // 手机端子菜单体验差，平铺处理
		menu.addItem((item) => {
			item.setTitle(tr("任务状态", "Task status")).setSection("tsl-status").setIcon("lucide-check-square");
			if (!flat && typeof item.setSubmenu === "function") {
				this.fillStatusMenu(item.setSubmenu(), editor, info);
			} else {
				flat = true;
				item.setTitle(tr("改为任务状态…", "Change to task status…"));
				item.onClick(() => {
					new StatusPickModal(this.app, this, (ch) => this.setListSelection(editor, ch)).open();
				});
			}
		});

		if (flat && info.hasTask) {
			menu.addItem((item) =>
				item
					.setTitle(tr("改为普通列表行", "Change to plain list item"))
					.setSection("tsl-status")
					.setIcon("lucide-list")
					.onClick(() => this.clearListSelection(editor)),
			);
		}
	}

	/** 子菜单：所有已有状态 + 普通列表行 */
	fillStatusMenu(sub, editor, info) {
		for (const g of this.allStatuses()) {
			const ch = g.status;
			const meta = this.getMeta(ch);
			sub.addItem((item) => {
				item.setTitle(tr(`[${shown(ch)}] ${meta.name || "未命名"}`, `[${shown(ch)}] ${meta.name || "Unnamed"}`))
					.setChecked(info.uniformChar === ch)
					.onClick(() => this.setListSelection(editor, ch));
				this.paintMenuIcon(item, meta);
			});
		}
		sub.addSeparator();
		sub.addItem((item) =>
			item
				.setTitle(tr("普通列表行（无状态）", "Plain list item (no status)"))
				.setIcon("lucide-list")
				.setChecked(info.uniformBullet)
				.onClick(() => this.clearListSelection(editor)),
		);
	}

	/** 给菜单项画上状态图标和颜色；画不上也不影响点击 */
	paintMenuIcon(item, meta) {
		try {
			item.setIcon(meta.icon || "lucide-circle");
			const el = item.iconEl || (item.dom && item.dom.querySelector(".menu-item-icon"));
			if (el) el.style.color = meta.color || "var(--text-muted)";
		} catch {
			/* 菜单图标只是锦上添花 */
		}
	}

	/** 统计选区里的列表行，决定菜单是否出现、勾选哪一项 */
	collectListInfo(editor) {
		const from = editor.getCursor("from").line;
		const to = editor.getCursor("to").line;
		const chars = new Set();
		let tasks = 0;
		let bullets = 0;

		for (let line = from; line <= to; line++) {
			const text = editor.getLine(line);
			const m = TASK_RE.exec(text);
			if (m) {
				tasks++;
				chars.add(m[2]);
			} else if (LIST_RE.test(text)) {
				bullets++;
			}
		}

		return {
			hasList: tasks + bullets > 0,
			hasTask: tasks > 0,
			uniformChar: tasks > 0 && bullets === 0 && chars.size === 1 ? chars.values().next().value : null,
			uniformBullet: bullets > 0 && tasks === 0,
		};
	}

	/* ---------------- 点击拦截 ---------------- */

	isCheckbox(el) {
		return el instanceof HTMLInputElement && el.type === "checkbox";
	}

	/**
	 * 编辑器里的复选框 → 解析出所在视图、行号和当前状态字符；
	 * 定位不到任务行（Dataview 自绘、嵌入块、代码块预览等）返回 null。
	 */
	resolveEditorTask(target) {
		if (!this.isCheckbox(target)) return null;
		const lineEl = target.closest(".cm-line");
		if (!lineEl) return null; // 阅读视图交给后处理器

		const view = this.findMarkdownView(lineEl);
		if (!view) return null;
		const cm = view.editor.cm;
		if (!cm || typeof cm.posAtDOM !== "function") return null;

		let line;
		try {
			line = cm.state.doc.lineAt(cm.posAtDOM(lineEl)).number - 1;
		} catch {
			return null;
		}
		const text = view.editor.getLine(line) || "";
		const m = TASK_RE.exec(text);
		if (!m) return null;
		return { view, line, text, ch: m[2] };
	}

	/** mousedown 已经解析过一次，click 阶段直接复用，省掉一次全叶遍历 */
	takeEditorTask(target) {
		const cached = this.pendingHit;
		this.pendingHit = null;
		if (cached && cached.target === target) {
			/* 两个事件之间理论上不会改文档，但还是核一次行内容，宁可重算 */
			if (cached.hit.view.editor.getLine(cached.hit.line) === cached.hit.text) {
				return cached.hit;
			}
		}
		return this.resolveEditorTask(target);
	}

	/** 这份绑定能不能定位回源码行 */
	canResolve(b) {
		try {
			return !!(b && b.ctx && typeof b.ctx.getSectionInfo === "function" && b.ctx.getSectionInfo(b.el));
		} catch {
			return false;
		}
	}

	onCheckboxMouseDown(evt) {
		try {
			this.pendingHit = null;
			if (!this.settings.clickToCycle) return;
			if (evt.button !== 0) return; // 右键 / 中键留给菜单和默认行为

			const target = evt.target;
			if (!this.isCheckbox(target)) return;

			/*
			 * 只拦本插件真的会接手的复选框。以前是"只要在 .cm-line 里就拦"，
			 * 结果 Dataview 自绘的、嵌入块里定位不到源码的复选框也被拦下，
			 * 而 click 阶段又切不动，点击就成了死键。
			 */
			const owned = this.ownedBoxes.get(target);
			if (owned) {
				if (!this.canResolve(owned)) return;
			} else {
				const hit = this.resolveEditorTask(target);
				if (!hit) return;
				this.pendingHit = { target, hit };
			}

			/* 拦在最前面，内置切换和它带来的 checked 状态都不会发生 */
			evt.preventDefault();
			evt.stopPropagation();
		} catch (e) {
			this.pendingHit = null;
			warn(tr("处理按下失败", "Failed to handle mousedown"), e);
		}
	}

	/**
	 * 把复选框的 DOM 状态改成和源码一致。
	 * 空格是未完成，其余一律算已勾选——不这样同步的话，
	 * 从已完成切回 [ ] 时复选框会停在打勾的样子。
	 */
	syncCheckbox(box, ch) {
		try {
			if (!box) return;
			const checked = ch !== " " && ch !== "";
			box.checked = checked;
			if (checked) box.setAttribute("checked", "");
			else box.removeAttribute("checked");
			box.setAttribute("data-task", ch);

			const host = box.closest("li.task-list-item, .HyperMD-task-line");
			if (host) {
				host.setAttribute("data-task", ch);
				host.classList.toggle("is-checked", checked);
			}
		} catch (e) {
			warn(tr("同步复选框失败", "Failed to sync the checkbox"), e);
		}
	}

	/**
	 * 从被点中的节点反查它所在的编辑器视图。
	 *
	 * 不能用 getActiveViewOfType：mousedown 已经在捕获阶段被拦掉，
	 * 点击复选框并不会激活所在窗格，于是"当前活动视图"很可能是分屏里的
	 * 另一篇笔记——照它去取行、写行，轻则毫无反应，重则改错文件。
	 */
	findMarkdownView(el) {
		let found = null;
		try {
			this.app.workspace.iterateAllLeaves((leaf) => {
				if (found) return;
				const v = leaf && leaf.view;
				if (v instanceof MarkdownView && v.containerEl && v.containerEl.contains(el)) {
					found = v;
				}
			});
		} catch {
			found = null;
		}
		if (found) return found;

		/* 兜底：活动视图也只有在确实包含这个节点时才认，宁可不动也不动错 */
		const active = this.app.workspace.getActiveViewOfType(MarkdownView);
		return active && active.containerEl && active.containerEl.contains(el) ? active : null;
	}

	/**
	 * 改一行但不动滚动位置。
	 *
	 * 不能用 editor.setLine：Obsidian 的 setLine / replaceRange 改完会把视图
	 * 滚到光标处。点复选框时 mousedown 已被拦下，光标没跟过来，还停在别处
	 * （常常是文首），于是每点一次页面就跳回光标那里（2026-10-08 实测）。
	 * 直接发 CodeMirror 事务只改文字、不带 scrollIntoView；撤销照常可用。
	 */
	setLineInPlace(editor, line, text) {
		const cm = editor && editor.cm;
		if (cm && cm.state && typeof cm.dispatch === "function") {
			const ln = cm.state.doc.line(line + 1);
			if (ln.text === text) return;
			cm.dispatch({ changes: { from: ln.from, to: ln.to, insert: text } });
			return;
		}
		editor.setLine(line, text);
	}

	onEditorClick(evt) {
		try {
			if (!this.settings.clickToCycle) return;
			if (evt.button !== 0) return;

			/* 阅读视图里的复选框交给后处理器挂的监听，这里只管编辑器 */
			const target = evt.target;
			if (!this.isCheckbox(target)) return;
			const hit = this.takeEditorTask(target);
			if (!hit) return;

			evt.preventDefault();
			evt.stopPropagation();
			const next = this.nextStatus(hit.ch, evt.shiftKey ? -1 : 1);
			this.setLineInPlace(hit.view.editor, hit.line, this.replaceStatus(hit.text, next));
			this.syncCheckbox(target, next);
		} catch (e) {
			// 出错就什么都不做，交回 Obsidian 的默认行为
			warn(tr("处理点击失败", "Failed to handle click"), e);
		}
	}

	attachReadingHandlers(el, ctx) {
		let boxes;
		try {
			boxes = el.querySelectorAll('input[type="checkbox"]');
		} catch {
			return;
		}
		if (boxes.length === 0) return;

		let index = 0;
		for (const box of boxes) {
			const binding = { el, ctx, index: index++ };

			/*
			 * 同一个复选框会被后处理器碰到两次：标注块、嵌入笔记、内联渲染
			 * 都会让内层容器和外层区块各跑一遍。监听只挂一次（重复挂会一次点击
			 * 连跳两格），但绑定要留能定位回源码的那一份——内层容器的
			 * ctx.getSectionInfo(el) 通常返回 null，认死第一次的话，
			 * 标注块和嵌入里的复选框会变成点了完全没反应。
			 */
			const prev = this.ownedBoxes.get(box);
			if (prev) {
				if (!this.canResolve(prev) && this.canResolve(binding)) {
					prev.el = binding.el;
					prev.ctx = binding.ctx;
					prev.index = binding.index;
				}
				continue;
			}
			this.ownedBoxes.set(box, binding);
			box.addEventListener("click", (evt) => this.onReadingClick(evt, box), this.listenerOpts);
		}
	}

	async onReadingClick(evt, box) {
		try {
			if (!this.settings.clickToCycle) return;
			if (evt.button !== 0) return;

			/*
			 * 先把源码位置解析出来，解析不了就整个放行交回 Obsidian，
			 * 免得拦下了却切不动。这几步都是同步的，
			 * 不影响下面"在 await 之前拦截"的要求。
			 */
			const b = this.ownedBoxes.get(box);
			if (!b) return;
			const info = b.ctx.getSectionInfo(b.el);
			if (!info) return;
			const file = this.app.vault.getAbstractFileByPath(b.ctx.sourcePath);
			if (!(file instanceof TFile)) return;
			const line = this.findTaskLine(info, b.index);
			if (line === null) return;

			/*
			 * 目标阶段的监听按注册先后触发，capture 参数在这里不起作用，
			 * stopPropagation 也管不住挂在同一个复选框上的其他监听。
			 * 要挡住 Obsidian 自带的勾选，只能用 stopImmediatePropagation，
			 * 而且必须在任何 await 之前调用。
			 */
			evt.preventDefault();
			evt.stopPropagation();
			evt.stopImmediatePropagation();

			if (box.dataset.tslBusy === "1") return; // 连点时上一次写入还没落盘
			box.dataset.tslBusy = "1";
			try {
				const next = await this.cycleInFile(file, line, evt.shiftKey ? -1 : 1);
				if (next !== null) this.syncCheckbox(box, next);
			} finally {
				delete box.dataset.tslBusy;
			}
		} catch (e) {
			warn(tr("处理点击失败", "Failed to handle click"), e);
		}
	}

	/** 在这个渲染区块对应的源码范围内，找到第 index 个任务行的绝对行号 */
	findTaskLine(info, index) {
		const lines = info.text.split("\n");
		const wholeDoc = lines.length > info.lineEnd;
		const start = wholeDoc ? info.lineStart : 0;
		const end = Math.min(wholeDoc ? info.lineEnd : lines.length - 1, lines.length - 1);

		let n = 0;
		let fence = null;
		for (let i = start; i <= end; i++) {
			const raw = lines[i] || "";

			/*
			 * 代码块里的 "- [ ] xxx" 不会渲染成复选框，但正则照样匹配。
			 * 不跳过的话，第 N 个复选框会被算到第 N 个"看起来像任务"的行上，
			 * 一旦区块里出现代码块，点击就会去改别的行。
			 */
			const f = FENCE_RE.exec(raw);
			if (f) {
				if (fence === null) fence = f[1][0];
				else if (f[1][0] === fence) fence = null;
				continue;
			}
			if (fence !== null) continue;

			if (TASK_RE.test(raw)) {
				if (n === index) return wholeDoc ? i : info.lineStart + i;
				n++;
			}
		}
		return null;
	}

	/* ---------------- 样式生成 ---------------- */

	cssAttr(ch) {
		if (ch === '"') return "'\"'";
		return '"' + ch.replace(/\\/g, "\\\\") + '"';
	}

	iconDataUri(iconId) {
		if (!iconId) return null;
		if (this.iconUriCache.has(iconId)) return this.iconUriCache.get(iconId);

		let uri = null;
		try {
			const svg = getIcon(iconId);
			if (svg) {
				svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");
				svg.setAttribute("stroke", "black");
				svg.setAttribute("stroke-width", "2.4");
				svg.removeAttribute("class");
				svg.removeAttribute("width");
				svg.removeAttribute("height");
				const raw = new XMLSerializer().serializeToString(svg).replace(/currentColor/g, "black");
				uri = "data:image/svg+xml," + encodeURIComponent(raw);
			}
		} catch {
			uri = null;
		}
		this.iconUriCache.set(iconId, uri);
		return uri;
	}

	buildCss(force) {
		if (!force && !this.settings.applyStyles) return "";

		const out = [tr("/* 由「任务状态图例」插件生成 */", "/* Generated by the Task Status Legend plugin */"), ""];

		/*
		 * 未完成态 [ ] 的还原规则：部分主题会把"有 data-task"或残留的
		 * checked 状态一律当成已完成来画（打勾、变色、加删除线），
		 * 这里显式还原成一个空方框。
		 */
		const emptyBoxes = [];
		const emptyLines = [];
		for (const ch of EMPTY_TASKS) {
			const v = this.cssAttr(ch);
			for (const sel of boxSelectors(v)) emptyBoxes.push(sel + ":checked");
			for (const sel of lineSelectors(v)) emptyLines.push(sel);
			/* 多带一条 .is-checked，压过主题里同名但更具体的完成态规则 */
			emptyLines.push(`li.task-list-item[data-task=${v}].is-checked`);
		}

		out.push(
			tr("/* [ ] 未完成：确保不被画成已完成 */", "/* [ ] open task: make sure it is never drawn as done */"),
		);
		out.push(
			cssRule(emptyBoxes, [
				"--checkbox-marker-color: transparent;",
				"background-color: transparent;",
				"background-image: none;",
				"-webkit-mask-image: none;",
				"mask-image: none;",
			]),
		);
		out.push(cssRule(emptyLines, ["text-decoration: none;", "opacity: 1;"]));
		out.push("");

		for (const g of this.allStatuses()) {
			if (g.status === " ") continue; // 未完成态只做上面的还原，不上色
			const m = this.getMeta(g.status);
			const paintBox = !!(m.color || m.icon);
			const textColor = this.settings.colorText && m.color;
			if (!paintBox && !m.strike && !textColor) continue;

			const v = this.cssAttr(g.status);
			out.push(tr(`/* [${g.status}] ${m.name || "未命名"} */`, `/* [${g.status}] ${m.name || "Unnamed"} */`));

			if (paintBox) {
				const decls = [
					"-webkit-appearance: none;",
					"appearance: none;",
					"--checkbox-marker-color: transparent;",
					"background-image: none;",
					"box-shadow: none;",
					"border: none;",
					`background-color: ${m.color || "var(--text-muted)"};`,
				];
				const uri = this.iconDataUri(m.icon);
				if (uri) {
					for (const prefix of ["-webkit-mask", "mask"]) {
						decls.push(`${prefix}-image: url("${uri}");`);
						decls.push(`${prefix}-size: contain;`);
						decls.push(`${prefix}-position: center;`);
						decls.push(`${prefix}-repeat: no-repeat;`);
					}
				} else {
					decls.push("border-radius: 3px;");
				}
				out.push(cssRule(boxSelectors(v), decls));
			}

			const textRules = [];
			if (textColor) textRules.push(`color: ${m.color};`);
			if (m.strike) {
				textRules.push("text-decoration: line-through;");
				textRules.push("opacity: 0.65;");
			}
			if (textRules.length) out.push(cssRule(lineSelectors(v), textRules));

			out.push("");
		}

		return out.join("\n");
	}

	refreshStyles() {
		if (!this.sheets) return;
		try {
			this.sheets.set(this.buildCss(false));
		} catch (e) {
			warn(tr("生成样式失败", "Failed to build styles"), e);
			this.sheets.set("");
		}
	}

	/* ---------------- 工具 ---------------- */

	async copyToClipboard(text, okMsg) {
		try {
			await navigator.clipboard.writeText(text);
			new Notice(okMsg);
		} catch (e) {
			warn(tr("复制到剪贴板失败", "Failed to copy to clipboard"), e);
			new Notice(tr("复制失败，详情见开发者控制台", "Copy failed, see the developer console"));
		}
	}

	copyLegendTable() {
		const rows = [
			tr("| 状态 | 名称 | 数量 | 文件数 |", "| Status | Name | Tasks | Files |"),
			"| --- | --- | --- | --- |",
		];
		for (const g of this.allStatuses()) {
			const label = g.status === " " ? tr("(空格)", "(space)") : g.status;
			const m = this.getMeta(g.status);
			rows.push(`| \`[${label}]\` | ${m.name || "—"} | ${g.count} | ${g.fileCount} |`);
		}
		this.copyToClipboard(rows.join("\n"), tr("图例已复制为 Markdown 表格", "Legend copied as a Markdown table"));
	}

	/** 在容器里画出一个状态的预览方块 */
	paintSwatch(el, ch) {
		const m = this.getMeta(ch);
		el.empty();
		el.style.color = m.color || "var(--text-muted)";

		let svg = null;
		if (m.icon) {
			try {
				svg = getIcon(m.icon);
			} catch {
				svg = null;
			}
		}
		if (svg) el.appendChild(svg);
		else el.setText("●");
		el.toggleClass("tsl-swatch-strike", !!m.strike);
	}
}

/* ================================================================== */
/* 弹窗                                                                */
/* ================================================================== */

/** 带图标预览的候选项：图标弹窗和状态弹窗共用一套结构 */
function renderSuggestionRow(el, text, paint) {
	el.addClass("tsl-icon-suggestion");
	paint(el.createDiv({ cls: "tsl-icon-suggestion-icon" }));
	el.createDiv({ cls: "tsl-icon-suggestion-name", text });
}

class IconSuggestModal extends FuzzySuggestModal {
	constructor(app, onChoose) {
		super(app);
		this.onChooseIcon = onChoose;
		this.setPlaceholder(tr("搜索图标名称，选「不使用图标」可清除", "Search icons; choose “No icon” to clear"));
	}

	getItems() {
		try {
			return [""].concat(getIconIds());
		} catch (e) {
			warn(tr("读取图标列表失败", "Failed to read the icon list"), e);
			return [""];
		}
	}

	getItemText(item) {
		return item === "" ? tr("不使用图标", "No icon") : item.replace(/^lucide-/, "");
	}

	renderSuggestion(match, el) {
		renderSuggestionRow(el, this.getItemText(match.item), (box) => {
			if (!match.item) {
				box.setText("—");
				return;
			}
			const svg = getIcon(match.item);
			if (svg) box.appendChild(svg);
		});
	}

	onChooseItem(item) {
		this.onChooseIcon(item);
	}
}

/** 选一个已知状态（加入循环，或直接设置任务状态） */
class StatusPickModal extends FuzzySuggestModal {
	constructor(app, plugin, onChoose, filter) {
		super(app);
		this.plugin = plugin;
		this.onChooseStatus = onChoose;
		this.filter = filter;
		this.setPlaceholder(tr("选择一个状态", "Choose a status"));
	}

	getItems() {
		const list = this.plugin.allStatuses().map((g) => g.status);
		return this.filter ? list.filter(this.filter) : list;
	}

	getItemText(ch) {
		const m = this.plugin.getMeta(ch);
		return tr(`[${shown(ch)}] ${m.name || "未命名"}`, `[${shown(ch)}] ${m.name || "Unnamed"}`);
	}

	renderSuggestion(match, el) {
		renderSuggestionRow(el, this.getItemText(match.item), (box) => this.plugin.paintSwatch(box, match.item));
	}

	onChooseItem(ch) {
		this.onChooseStatus(ch);
	}
}

/** 新建状态 */
class NewStatusModal extends Modal {
	constructor(app, plugin, onDone) {
		super(app);
		this.plugin = plugin;
		this.onDone = onDone;
		this.char = "";
		this.name = "";
		this.addToCycle = false;
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.empty();
		this.titleEl.setText(tr("新建任务状态", "New task status"));

		new Setting(contentEl)
			.setName(tr("状态字符", "Status character"))
			.setDesc(tr("方括号里的那一个字符，比如 / 或 ?", "The single character inside the brackets, e.g. / or ?"))
			.addText((t) => {
				t.setPlaceholder(tr("单个字符", "One character")).onChange((v) => (this.char = v));
				t.inputEl.maxLength = 1;
				window.setTimeout(() => t.inputEl.focus(), 0);
			});

		new Setting(contentEl)
			.setName(tr("名称", "Name"))
			.addText((t) => t.setPlaceholder(tr("比如 进行中", "e.g. In progress")).onChange((v) => (this.name = v)));

		new Setting(contentEl)
			.setName(tr("加入点击循环", "Add to click cycle"))
			.setDesc(
				tr("加入后，点击复选框时会轮到这个状态。", "Clicking a checkbox will then cycle through this status."),
			)
			.addToggle((t) => t.setValue(false).onChange((v) => (this.addToCycle = v)));

		new Setting(contentEl).addButton((b) =>
			b
				.setButtonText(tr("创建", "Create"))
				.setCta()
				.onClick(() => this.submit()),
		);
	}

	async submit() {
		const ch = this.char;
		if (!isChar(ch)) {
			new Notice(tr("状态字符必须是一个字符", "The status must be exactly one character"));
			return;
		}
		/* 方括号会把任务行的语法直接写坏 */
		if (ch === "[" || ch === "]") {
			new Notice(tr("方括号不能作为状态字符", "Brackets cannot be used as a status"));
			return;
		}
		if (this.plugin.statusExists(ch)) {
			new Notice(tr("这个状态已经存在了", "This status already exists"));
			return;
		}

		await this.plugin.createStatus(ch, this.name);
		if (this.addToCycle) await this.plugin.addToCycle(ch);
		this.close();
		if (this.onDone) this.onDone(ch);
	}

	onClose() {
		this.contentEl.empty();
	}
}

/* ================================================================== */
/* 设置页                                                              */
/* ================================================================== */

class TaskStatusSettingTab extends PluginSettingTab {
	constructor(app, plugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	/** 重画设置页，并把滚动位置留在原处 */
	refresh() {
		if (!this.containerEl.isConnected) return; // 设置页已经关掉了
		const scroller = this.findScroller();
		const top = scroller ? scroller.scrollTop : 0;
		this.display();
		if (!scroller) return;
		scroller.scrollTop = top;
		/* 重画后高度要下一帧才稳定，再兜一次 */
		window.requestAnimationFrame(() => {
			scroller.scrollTop = top;
		});
	}

	findScroller() {
		let el = this.containerEl;
		while (el) {
			if (el.scrollHeight > el.clientHeight + 1) {
				const overflow = window.getComputedStyle(el).overflowY;
				if (overflow === "auto" || overflow === "scroll") return el;
			}
			el = el.parentElement;
		}
		return this.containerEl;
	}

	display() {
		const { containerEl } = this;
		containerEl.empty();
		containerEl.addClass("tsl-settings");

		this.renderGeneral();
		this.renderCycle();
		this.renderStatusList();

		/* 首次打开设置页时才扫描全库，启动过程不做这件事 */
		if (!this.plugin.scanned && !this.plugin.scanPromise) {
			this.plugin
				.scan()
				.then(() => this.refresh())
				.catch((e) => warn(tr("扫描失败", "Scan failed"), e));
		}
	}

	/* ---------------- 通用 ---------------- */

	/** 开关项都是同一个套路，收成一个helper */
	addToggle(name, desc, key, onDone) {
		const s = this.plugin.settings;
		new Setting(this.containerEl)
			.setName(name)
			.setDesc(desc)
			.addToggle((t) =>
				t.setValue(s[key]).onChange(async (v) => {
					s[key] = v;
					await this.plugin.saveSettings();
					if (onDone) onDone();
				}),
			);
	}

	renderGeneral() {
		const { containerEl } = this;
		const s = this.plugin.settings;

		new Setting(containerEl).setName(tr("通用", "General")).setHeading();

		this.addToggle(
			tr("应用样式到笔记", "Apply styles to notes"),
			tr(
				"关闭后笔记里的复选框恢复主题原样，只保留统计和循环功能。",
				"When off, checkboxes look as your theme draws them; statistics and cycling still work.",
			),
			"applyStyles",
		);
		this.addToggle(
			tr("任务文字跟随状态颜色", "Color task text"),
			tr(
				"除了复选框，整行任务文字也用状态颜色显示。",
				"Also color the whole task line with the status color, not just the checkbox.",
			),
			"colorText",
		);
		this.addToggle(
			tr("点击复选框按循环顺序切换", "Click a checkbox to cycle"),
			tr(
				"关闭后恢复 Obsidian 默认的完成/未完成切换，循环顺序只对命令生效。",
				"When off, clicking toggles done / not done as Obsidian does by default; the cycle order then only applies to the commands.",
			),
			"clickToCycle",
		);
		this.addToggle(
			tr("编辑笔记后自动重新扫描", "Rescan automatically after edits"),
			tr(
				"默认关闭。开启后会监听库索引变化并定期重扫，统计更及时，但会增加启动和编辑时的开销。修改后需重启 Obsidian 生效。",
				"Off by default. When on, the plugin listens to index changes and rescans periodically: statistics stay current, at some cost during startup and editing. Restart Obsidian to apply.",
			),
			"autoScan",
		);

		new Setting(containerEl)
			.setName(tr("排序方式", "Sort by"))
			.setDesc(tr("影响下方状态列表的排列。", "Order of the status list below."))
			.addDropdown((d) =>
				d
					.addOption("count", tr("按使用次数", "Usage count"))
					.addOption("status", tr("按字符顺序", "Character"))
					.addOption("cycle", tr("循环顺序优先", "Cycle order first"))
					.setValue(s.sortBy)
					.onChange(async (v) => {
						s.sortBy = v;
						await this.plugin.saveSettings();
						this.refresh();
					}),
			);

		new Setting(containerEl)
			.setName(tr("排除文件夹", "Excluded folders"))
			.setDesc(
				tr(
					"每行一个路径，这些文件夹里的任务不参与统计。改完记得重新扫描。",
					"One path per line. Tasks in these folders are not counted. Rescan after changing this.",
				),
			)
			.addTextArea((t) => {
				t.setPlaceholder(tr("模板\n归档/2024", "Templates\nArchive/2024"))
					.setValue(s.excludeFolders)
					.onChange((v) => {
						s.excludeFolders = v;
						this.plugin.queueSave(); // 打字过程中不每个键都写盘
					});
				t.inputEl.rows = 4;
			});
	}

	/* ---------------- 循环顺序 ---------------- */

	renderCycle() {
		const { containerEl } = this;
		const plugin = this.plugin;
		const cycle = plugin.settings.cycle;

		new Setting(containerEl).setName(tr("点击循环顺序", "Click cycle")).setHeading();

		new Setting(containerEl)
			.setName(tr("顺序", "Order"))
			.setDesc(
				tr(
					"拖动整行可任意排序，也可以用箭头按钮。最后一个会回到第一个。",
					"Drag rows or use the arrows to reorder. After the last status the cycle starts over.",
				),
			)
			.addButton((b) =>
				b.setButtonText(tr("加入状态", "Add status")).onClick(() => {
					new StatusPickModal(
						this.app,
						plugin,
						async (ch) => {
							await plugin.addToCycle(ch);
							this.refresh();
						},
						(ch) => !plugin.settings.cycle.includes(ch),
					).open();
				}),
			);

		const list = containerEl.createDiv({ cls: "tsl-cycle" });
		cycle.forEach((ch, idx) => this.renderCycleRow(list, ch, idx, cycle.length));

		containerEl.createDiv({
			cls: "tsl-hint",
			text:
				tr("当前：", "Current: ") +
				cycle.map((c) => `[${shown(c)}]`).join(" → ") +
				tr(
					" → 回到开头。按住 Shift 点击复选框可反向切换。",
					" → back to the start. Shift-click a checkbox to cycle backwards.",
				),
		});
	}

	renderCycleRow(list, ch, idx, total) {
		const plugin = this.plugin;
		const row = list.createDiv({ cls: "tsl-cycle-row" });
		row.draggable = true;

		setIcon(row.createDiv({ cls: "tsl-handle" }), "grip-vertical");
		row.createDiv({ cls: "tsl-step", text: String(idx + 1) });
		plugin.paintSwatch(row.createDiv({ cls: "tsl-swatch" }), ch);
		row.createDiv({ cls: "tsl-marker", text: `[${shown(ch)}]` });
		row.createDiv({
			cls: "tsl-cycle-name",
			text: plugin.getMeta(ch).name || tr("未命名", "Unnamed"),
		});

		const ctrl = row.createDiv({ cls: "tsl-controls" });
		this.iconButton(ctrl, "arrow-up", tr("上移", "Move up"), async () => {
			if (await plugin.moveInCycle(idx, Math.max(0, idx - 1))) this.refresh();
		});
		this.iconButton(ctrl, "arrow-down", tr("下移", "Move down"), async () => {
			if (await plugin.moveInCycle(idx, Math.min(total - 1, idx + 1))) this.refresh();
		});
		this.iconButton(ctrl, "x", tr("从循环中移除", "Remove from cycle"), async () => {
			if (await plugin.removeFromCycle(ch)) this.refresh();
		});

		/* 拖拽排序 */
		row.addEventListener("dragstart", (e) => {
			e.dataTransfer.setData("text/plain", String(idx));
			e.dataTransfer.effectAllowed = "move";
			row.addClass("tsl-dragging");
		});
		row.addEventListener("dragend", () => row.removeClass("tsl-dragging"));
		row.addEventListener("dragover", (e) => {
			e.preventDefault();
			e.dataTransfer.dropEffect = "move";
			if (!row.hasClass("tsl-dragover")) row.addClass("tsl-dragover");
		});
		row.addEventListener("dragleave", () => row.removeClass("tsl-dragover"));
		row.addEventListener("drop", async (e) => {
			e.preventDefault();
			row.removeClass("tsl-dragover");
			const from = parseInt(e.dataTransfer.getData("text/plain"), 10);
			if (Number.isNaN(from)) return;
			if (await plugin.moveInCycle(from, idx)) this.refresh();
		});
	}

	/* ---------------- 状态列表 ---------------- */

	renderStatusList() {
		const { containerEl } = this;
		const plugin = this.plugin;

		new Setting(containerEl).setName(tr("状态列表", "Statuses")).setHeading();

		const data = plugin.allStatuses();
		const total = data.reduce((sum, g) => sum + g.count, 0);

		new Setting(containerEl)
			.setName(tr("扫描结果", "Scan result"))
			.setDesc(
				data.length
					? tr(
							`共 ${data.length} 种状态、${total} 条任务。名称和外观都需要自己设置。`,
							`${data.length} statuses, ${total} tasks. Names and appearance are up to you.`,
						)
					: tr(
							"还没有扫描到任何任务，点右侧按钮扫描一次。",
							"No tasks found yet. Click the button on the right to scan.",
						),
			)
			.addButton((b) =>
				b.setButtonText(tr("重新扫描", "Rescan")).onClick(async () => {
					await plugin.scan();
					new Notice(
						tr(
							`扫描完成，共 ${plugin.statusData.length} 种状态`,
							`Scan complete: ${plugin.statusData.length} statuses`,
						),
					);
					this.refresh();
				}),
			)
			.addButton((b) =>
				b
					.setButtonText(tr("新建状态", "New status"))
					.setCta()
					.onClick(() => new NewStatusModal(this.app, plugin, () => this.refresh()).open()),
			)
			.addExtraButton((b) =>
				b
					.setIcon("table")
					.setTooltip(tr("复制图例为 Markdown 表格", "Copy legend as Markdown table"))
					.onClick(() => plugin.copyLegendTable()),
			)
			.addExtraButton((b) =>
				b
					.setIcon("code")
					.setTooltip(tr("复制生成的 CSS", "Copy generated CSS"))
					.onClick(() =>
						plugin.copyToClipboard(
							plugin.buildCss(true),
							tr("CSS 已复制到剪贴板", "CSS copied to clipboard"),
						),
					),
			);

		for (const g of data) this.renderStatusRow(containerEl, g);

		if (data.length) {
			new Setting(containerEl)
				.setName(tr("清空全部状态配置", "Reset all status settings"))
				.setDesc(
					tr(
						"清空所有状态的名称、颜色、图标和删除线，状态本身保留。",
						"Clears the name, color, icon and strikethrough of every status. The statuses themselves stay.",
					),
				)
				.addButton((b) =>
					b
						.setButtonText(tr("清空", "Reset"))
						.setWarning()
						.onClick(async () => {
							plugin.settings.statuses = {};
							await plugin.saveSettings();
							new Notice(tr("已清空全部状态配置", "All status settings reset"));
							this.refresh();
						}),
				);
		}
	}

	renderStatusRow(containerEl, g) {
		const plugin = this.plugin;
		const ch = g.status;
		const meta = plugin.getMeta(ch);
		const isSpace = ch === " ";
		const used = g.count > 0;
		const cycleIndex = plugin.settings.cycle.indexOf(ch);
		const inCycle = cycleIndex !== -1;

		const setting = new Setting(containerEl);
		setting.settingEl.addClass("tsl-status-setting");

		setting.nameEl.empty();
		const nameWrap = setting.nameEl.createDiv({ cls: "tsl-setting-name" });
		const swatch = nameWrap.createDiv({ cls: "tsl-swatch" });
		plugin.paintSwatch(swatch, ch);
		nameWrap.createDiv({ cls: "tsl-marker", text: `[${shown(ch)}]` });

		const parts = [
			used
				? tr(`${g.count} 条任务 · ${g.fileCount} 个文件`, `${g.count} tasks · ${g.fileCount} files`)
				: tr("库中未使用", "Not used in the vault"),
		];
		if (inCycle) parts.push(tr(`循环第 ${cycleIndex + 1} 位`, `#${cycleIndex + 1} in cycle`));
		if (isSpace)
			parts.push(
				tr(
					"Markdown 原生的未完成态，只做还原、不上色",
					"Markdown's built-in open task: only restored, never colored",
				),
			);
		setting.setDesc(parts.join(" · "));

		/* 名称：边打字边存太频繁，交给防抖 */
		setting.addText((t) => {
			t.setPlaceholder(tr("起个名字…", "Name…"))
				.setValue(meta.name)
				.onChange((v) => plugin.setMetaSoon(ch, { name: v.trim() }));
			t.inputEl.addClass("tsl-setting-nameinput");
		});

		if (!isSpace) {
			/* 颜色：拖动取色器时 onChange 连发，同样走防抖 */
			setting.addColorPicker((c) =>
				c.setValue(meta.color || "#888888").onChange((v) => {
					plugin.setMetaSoon(ch, { color: v });
					plugin.paintSwatch(swatch, ch);
				}),
			);

			/* 图标 */
			setting.addExtraButton((b) => {
				b.setIcon("image")
					.setTooltip(tr("选择图标", "Choose icon"))
					.onClick(() => {
						new IconSuggestModal(this.app, async (icon) => {
							await plugin.setMeta(ch, { icon });
							plugin.paintSwatch(swatch, ch);
							b.extraSettingsEl.toggleClass("tsl-active", !!icon);
						}).open();
					});
				b.extraSettingsEl.toggleClass("tsl-active", !!meta.icon);
			});

			/* 删除线 */
			setting.addExtraButton((b) => {
				b.setIcon("strikethrough")
					.setTooltip(tr("切换删除线", "Toggle strikethrough"))
					.onClick(async () => {
						const next = !plugin.getMeta(ch).strike;
						await plugin.setMeta(ch, { strike: next });
						plugin.paintSwatch(swatch, ch);
						b.extraSettingsEl.toggleClass("tsl-active", next);
					});
				b.extraSettingsEl.toggleClass("tsl-active", meta.strike);
			});
		}

		/* 加入 / 移出循环 */
		setting.addExtraButton((b) => {
			b.setIcon("repeat")
				.setTooltip(
					inCycle ? tr("从循环中移除", "Remove from cycle") : tr("加入点击循环", "Add to click cycle"),
				)
				.onClick(async () => {
					const ok = inCycle ? await plugin.removeFromCycle(ch) : await plugin.addToCycle(ch);
					if (ok) this.refresh();
				});
			b.extraSettingsEl.toggleClass("tsl-active", inCycle);
		});

		/* 删除 或 恢复默认 */
		if (!used && !isSpace) {
			setting.addExtraButton((b) =>
				b
					.setIcon("trash-2")
					.setTooltip(tr("删除这个状态", "Delete this status"))
					.onClick(async () => {
						await plugin.deleteStatus(ch);
						this.refresh();
					}),
			);
		} else {
			setting.addExtraButton((b) =>
				b
					.setIcon("rotate-ccw")
					.setTooltip(tr("清空这一项的名称和外观", "Reset name and appearance"))
					.onClick(async () => {
						await plugin.resetMeta(ch);
						this.refresh();
					}),
			);
		}
	}

	iconButton(parent, icon, tip, onClick) {
		const btn = parent.createEl("button", {
			cls: "tsl-icon-button",
			attr: { type: "button", "aria-label": tip },
		});
		setIcon(btn, icon);
		btn.addEventListener("click", onClick);
		return btn;
	}
}

module.exports = TaskStatusPlugin;
