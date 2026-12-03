const {
  Plugin,
  TextComponent,
  ToggleComponent,
  AbstractInputSuggest,
  TFile,
  getAllTags,
  setIcon,
  debounce,
} = require("obsidian");

const DEFAULTS = { exclusions: [] };
const GRAPH_TYPES = ["graph", "localgraph"];

const OPERATORS = [
  { op: "path", icon: "folder", hint: "Match notes by folder path" },
  { op: "file", icon: "file", hint: "Match notes by file name" },
  { op: "tag", icon: "hash", hint: "Match notes by tag" },
];

// Autocomplete for the query box: path:, file: and tag: with folder/file/tag values.
class QuerySuggest extends AbstractInputSuggest {
  constructor(app, inputEl) {
    super(app, inputEl);
    this.inputEl = inputEl;
  }

  // Vault lists are read once per input, and filtered locally on each keystroke.
  lists() {
    if (!this._lists) {
      const folders = this.app.vault.getAllFolders().map((f) => f.path);
      this._lists = {
        folders: folders.filter((p) => p && p !== "/").sort((a, b) => a.localeCompare(b)),
        files: this.app.vault.getFiles().map((f) => f.path).sort((a, b) => a.localeCompare(b)),
        tags: Object.keys(this.app.metadataCache.getTags() || {})
          .map((t) => t.replace(/^#/, ""))
          .sort((a, b) => a.localeCompare(b)),
      };
    }
    return this._lists;
  }

  // Case-insensitive substring match, prefix matches and shorter paths first.
  filter(list, term) {
    if (!term) return list;
    const t = term.toLowerCase();
    const rank = (s) => {
      const i = s.toLowerCase().indexOf(t);
      return i < 0 ? Infinity : i;
    };
    return list.filter((s) => rank(s) !== Infinity).sort((a, b) => rank(a) - rank(b) || a.length - b.length);
  }

  operatorItems(term) {
    const t = term.toLowerCase();
    return OPERATORS.filter((o) => (o.op + ":").startsWith(t)).map((o) => ({
      label: o.op + ":",
      value: o.op + ":",
      icon: o.icon,
      hint: o.hint,
      op: o.op,
    }));
  }

  getSuggestions(query) {
    const raw = (query || "").replace(/^\s+/, "");
    const m = /^(-?)(path|file|tag):(.*)$/i.exec(raw);
    const lists = this.lists();
    let items;

    if (!m) {
      // no operator yet: operators on an empty box, then folder/file/tag values for the typed text
      const term = raw.trim();
      items = this.operatorItems(term);
      const room = () => 50 - items.length;
      if (!term) {
        for (const p of lists.folders.slice(0, room())) items.push({ label: p, value: `path:${p}/`, icon: "folder" });
        return items;
      }
      for (const p of this.filter(lists.folders, term).slice(0, Math.min(20, room()))) {
        items.push({ label: p, value: `path:${p}/`, icon: "folder" });
      }
      for (const f of this.filter(lists.files, term).slice(0, Math.min(20, room()))) {
        items.push({ label: f.split("/").pop(), value: `file:${f.split("/").pop()}`, icon: "file" });
      }
      for (const t of this.filter(lists.tags, term.replace(/^#/, "")).slice(0, Math.min(10, room()))) {
        items.push({ label: "#" + t, value: `tag:#${t}`, icon: "hash" });
      }
      return items;
    }

    const neg = m[1];
    const op = m[2].toLowerCase();
    const term = m[3].trim();
    const prefix = neg + op + ":";
    if (op === "path") {
      items = this.filter(lists.folders, term).map((p) => ({ label: p, value: `${prefix}${p}/`, icon: "folder" }));
    } else if (op === "file") {
      items = this.filter(lists.files, term).map((f) => ({
        label: f.split("/").pop(),
        value: `${prefix}${f.split("/").pop()}`,
        icon: "file",
      }));
    } else {
      items = this.filter(lists.tags, term.replace(/^#/, "")).map((t) => ({
        label: "#" + t,
        value: `${prefix}#${t}`,
        icon: "hash",
      }));
    }
    return items.slice(0, 50);
  }

  renderSuggestion(item, el) {
    el.addClass("graph-exclusions-suggest");
    const icon = el.createSpan({ cls: "graph-exclusions-suggest-icon" });
    setIcon(icon, item.icon);
    const text = el.createDiv({ cls: "suggestion-content graph-exclusions-suggest-text" });
    if (item.hint) {
      text.createDiv({ cls: "graph-exclusions-suggest-label", text: item.label });
      text.createDiv({ cls: "suggestion-note", text: item.hint });
    } else {
      text.setText(item.label);
    }
  }

  selectSuggestion(item) {
    this.setValue(item.value);
    this.inputEl.dispatchEvent(new Event("input"));
    // Operator and folder picks are not a finished rule: the input event above
    // reopened the popover with the matching values, so leave it open instead
    // of closing it right away.
    const complete = !item.op && !item.value.endsWith("/");
    if (complete) this.close();
  }
}

module.exports = class GraphExclusions extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    this.patched = new Set();
    this.saveAndRefresh = debounce(() => { this.saveData(this.settings); this.refresh(); }, 300, true);

    this.app.workspace.onLayoutReady(() => this.setupAll());
    this.registerEvent(this.app.workspace.on("layout-change", () => this.setupAll()));
  }

  onunload() {
    for (const r of [...this.patched]) this.unpatchRenderer(r);
    document.querySelectorAll(".graph-exclusions").forEach((el) => el.remove());
  }

  graphViews() {
    return GRAPH_TYPES.flatMap((t) => this.app.workspace.getLeavesOfType(t)).map((l) => l.view);
  }

  setupAll() {
    this.prune();
    for (const view of this.graphViews()) {
      this.patchRenderer(view);
      this.injectUI(view);
    }
  }

  // Restores a renderer to its original setData and releases its data copy.
  unpatchRenderer(r) {
    this.patched.delete(r);
    const orig = r._geRestore;
    const data = r._geOriginal;
    delete r.setData;
    if (orig && r.setData !== orig) r.setData = orig;
    delete r._geOriginal;
    delete r._geRestore;
    if (data && typeof r.setData === "function") {
      try {
        r.setData(data);
      } catch (e) {}
    }
  }

  // Drops renderers of graphs that were closed, so their data is not kept alive.
  prune() {
    const live = new Set(this.graphViews().map((v) => v.renderer));
    for (const r of [...this.patched]) if (!live.has(r) || r.destroyed) this.unpatchRenderer(r);
  }

  // Intercepts the data the graph draws and removes excluded nodes (and their links).
  patchRenderer(view) {
    const r = view.renderer;
    if (!r || typeof r.setData !== "function") {
      console.warn("[graph-exclusions] Graph renderer not found; Obsidian internals may have changed.");
      return;
    }
    if (this.patched.has(r)) return;
    const orig = r.setData;
    r.setData = (data) => {
      r._geOriginal = data;
      return orig.call(r, this.filter(data));
    };
    r._geRestore = orig;
    this.patched.add(r);
    // force an already open graph to redraw through the filter
    const engine = view.dataEngine || view.engine;
    if (engine && typeof engine.render === "function") engine.render();
  }

  refresh() {
    for (const r of [...this.patched]) {
      if (r.destroyed) {
        this.unpatchRenderer(r);
        continue;
      }
      if (r._geOriginal) r.setData(r._geOriginal);
    }
  }

  filter(data) {
    // rules that are empty or use an unknown operator are kept in the panel but not applied
    const active = this.settings.exclusions.filter((e) => e.enabled && !this.validateQuery(e.query));
    if (!active.length || !data || !data.nodes) return data;

    const removed = new Set(Object.keys(data.nodes).filter((id) => active.some((e) => this.matches(id, e.query))));
    if (!removed.size) return data;

    const nodes = {};
    for (const [id, node] of Object.entries(data.nodes)) {
      if (removed.has(id)) continue;
      const links = {};
      for (const [target, v] of Object.entries(node.links || {})) if (!removed.has(target)) links[target] = v;
      nodes[id] = Object.assign({}, node, { links });
    }
    return Object.assign({}, data, { nodes });
  }

  // Supports path:, tag:, file: and plain text (searched in the path). A leading "-" is ignored.
  matches(id, rawQuery) {
    const q = rawQuery.trim().replace(/^-/, "");
    const i = q.indexOf(":");
    const key = i > 0 ? q.slice(0, i).toLowerCase() : "";
    const value = (i > 0 ? q.slice(i + 1) : q).trim().replace(/^"(.*)"$/, "$1").toLowerCase();
    if (!value) return false;
    const path = id.toLowerCase();

    if (key === "path") return path.includes(value);
    if (key === "file") return path.split("/").pop().includes(value);
    if (key === "tag") {
      const tag = value.replace(/^#/, "");
      if (path.startsWith("#")) {
        // tag node (when "Tags" is enabled): a parent tag also hides its children
        const nodeTag = path.slice(1);
        return nodeTag === tag || nodeTag.startsWith(tag + "/");
      }
      const file = this.app.vault.getAbstractFileByPath(id);
      if (!(file instanceof TFile)) return false;
      const cache = this.app.metadataCache.getFileCache(file);
      const tags = (cache && getAllTags(cache)) || [];
      return tags.some((t) => {
        const n = t.replace(/^#/, "").toLowerCase();
        return n === tag || n.startsWith(tag + "/");
      });
    }
    return path.includes(value);
  }

  injectUI(view) {
    const controls = view.containerEl.querySelector(".graph-controls");
    if (!controls) return;
    const ensure = () => {
      if (!controls.isConnected) return;
      const children = controls.querySelector(".mod-filter .tree-item-children");
      if (children && !children.querySelector(".graph-exclusions")) this.buildUI(children);
    };
    ensure();
    if (!view._geObserver) {
      view._geObserver = new MutationObserver(ensure);
      view._geObserver.observe(controls, { childList: true, subtree: true });
      // the view owns the observer: it is disconnected when the graph closes
      view.register(() => {
        view._geObserver.disconnect();
        view._geObserver = null;
      });
    }
  }

  // Returns null when the rule is usable, or the reason it will be ignored.
  validateQuery(query) {
    const q = (query || "").trim().replace(/^-/, "");
    if (!q) return "empty";
    const i = q.indexOf(":");
    if (i < 0) return null;
    const key = q.slice(0, i).toLowerCase();
    if (!OPERATORS.some((o) => o.op === key)) return "unknown";
    if (!q.slice(i + 1).trim()) return "empty";
    return null;
  }

  buildUI(parent) {
    const box = parent.createDiv({ cls: "graph-exclusions" });
    box.createDiv({ cls: "graph-exclusions-title", text: "Exclusions" });
    const list = box.createDiv();

    const render = () => {
      // re-render every instance (global and local graph) so they stay in sync
      document.querySelectorAll(".graph-exclusions").forEach((el) => el._geRender && el._geRender());
    };

    box._geRender = () => {
      // close suggestion popovers of the inputs that are about to be rebuilt
      (box._geSuggests || []).forEach((s) => { try { s.close(); } catch (e) {} });
      box._geSuggests = [];
      list.empty();
      this.settings.exclusions.forEach((ex, idx) => {
        const row = list.createDiv({ cls: "graph-exclusions-row" });
        const invalid = this.validateQuery(ex.query);
        if (invalid) row.addClass("graph-exclusions-row--invalid");
        if (invalid === "unknown") row.setAttr("title", "Unknown operator (use path:, file: or tag:)");
        if (invalid === "empty") row.setAttr("title", "Empty rule: not applied");
        const del = row.createDiv({ cls: "clickable-icon", attr: { "aria-label": "Remove" } });
        setIcon(del, "x");
        del.onclick = () => { this.settings.exclusions.splice(idx, 1); this.saveAndRefresh(); render(); };

        const field = new TextComponent(row)
          .setPlaceholder("path:folder or tag:#tag")
          .setValue(ex.query)
          .onChange((v) => { ex.query = v; row.toggleClass("graph-exclusions-row--invalid", !!this.validateQuery(v)); this.saveAndRefresh(); });
        box._geSuggests.push(new QuerySuggest(this.app, field.inputEl));

        new ToggleComponent(row)
          .setValue(ex.enabled)
          .onChange((v) => { ex.enabled = v; this.saveAndRefresh(); });
      });
    };

    const btn = box.createEl("button", { cls: "graph-exclusions-add", text: "New exclusion" });
    btn.onclick = () => { this.settings.exclusions.push({ query: "", enabled: true }); this.saveData(this.settings); render(); };

    box._geRender();
  }
};

/* nosourcemap */