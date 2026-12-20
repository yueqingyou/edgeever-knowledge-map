// EdgeEver API v2。分发包不包含任何工作区的实际节点或笔记标识。
const TAG = "图谱导航";
const PANEL = "explore";
const VIEWPORT = ".edgeever-diagram-scroller";
const CANVAS = VIEWPORT + ' .edgeever-diagram-canvas[data-diagram-kind="mind-map"]';
const CELL = ".x6-node[data-cell-id]";
const noteId = (id) => typeof id === "string" && /^memo_[a-z0-9_-]{1,150}$/i.test(id);
const text = (value) => typeof value === "string" && value.trim().length > 0;

function requireData(ok, reason) {
  if (!ok) throw new Error(reason);
}

// 私有映射与原生导图通过节点 ID 连接。标题调整、重排与重名均不影响目标。
export function readAtlas(data) {
  requireData(data?.v === 1 && noteId(data.diagram) && text(data.name) &&
    Array.isArray(data.bindings), "图谱配置不完整，请核对导航页中的图谱块。");
  const bindings = new Map();
  for (const link of data.bindings) {
    requireData(text(link?.node) && noteId(link.to) &&
      (link.hint === undefined || text(link.hint)), "图谱缺少可用的笔记目标。");
    requireData(!bindings.has(link.node), "同一节点存在多个目标，请检查图谱配置。");
    bindings.set(link.node, link);
  }
  return { diagram: data.diagram, name: data.name, bindings };
}

export function readNeighbors(data) {
  requireData(data?.v === 1 && text(data.center) && Array.isArray(data.edges) &&
    data.edges.length && data.edges.every(edge => noteId(edge?.to) && text(edge.label) && text(edge.why)),
    "关联信息不完整，请使用下方的正文链接。");
  requireData(new Set(data.edges.map(edge => edge.to)).size === data.edges.length,
    "相邻笔记有重复，请检查关联信息。");
  return data;
}

export function connectTree(atlas, graph) {
  requireData(graph?.kind === "mind-map" && Array.isArray(graph.nodes) && graph.nodes.length > 0,
    "未找到有效的思维导图。");
  const nodes = new Map();
  for (const node of graph.nodes) {
    requireData(text(node?.id) && !nodes.has(node.id) && typeof node.label === "string",
      "导图节点标识缺失、重复或缺少名称。");
    nodes.set(node.id, {
      id: node.id, label: node.label.trim() || "未命名节点",
      link: atlas.bindings.get(node.id), children: [],
    });
  }
  let root;
  for (const { id, parentId } of graph.nodes) {
    if (parentId) {
      requireData(nodes.has(parentId), "导图存在失去父节点的分支。");
      nodes.get(parentId).children.push(nodes.get(id));
    } else {
      requireData(!root, "导图有多个根节点。");
      root = nodes.get(id);
    }
  }
  requireData(root, "导图缺少根节点。");
  const queue = [root];
  for (const n of queue) queue.push(...n.children);
  requireData(queue.length === nodes.size, "部分导图节点形成了环，无法从根节点到达。");
  root.children.forEach((branch, index) => { branch.tone = String(index % 5); });
  return { root, nodes, atlas };
}

export function searchTree(root, value) {
  const words = value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return root;
  function filter(node) {
    const content = (node.label + " " + (node.link?.hint || "")).toLowerCase();
    if (words.every(word => content.includes(word))) return node;
    const children = node.children.map(filter).filter(Boolean);
    return children.length ? { ...node, children } : null;
  }
  return filter(root);
}

export async function findAtlases(context) {
  const pages = [];
  let offset = 0;
  // 宿主先分页，再按标签过滤；空页可能仍有下一页。
  for (;;) {
    const page = await context.notes.query({ tags: [TAG], offset, limit: 200 });
    for (const note of page.notes) if (note.kind === "text") pages.push(note.id);
    if (page.nextOffset === null) break;
    requireData(Number.isSafeInteger(page.nextOffset) && page.nextOffset > offset, "笔记分页异常。");
    offset = page.nextOffset;
  }
  const maps = new Map();
  for (const id of new Set(pages)) {
    const page = await context.notes.get(id);
    for (const n of page.contentJson.content) {
      if (n.type !== "edgeeverPluginEmbed" || n.attrs?.pluginId !== context.pluginId ||
        n.attrs.type !== "atlas") continue;
      const map = readAtlas(JSON.parse(n.attrs.dataJson));
      requireData(!maps.has(map.diagram), "同一导图有多个导航来源，请保留一份映射。");
      maps.set(map.diagram, map);
    }
  }
  return maps;
}

function element(tag, cls, label) {
  const out = document.createElement(tag);
  if (cls) out.className = cls;
  if (label !== undefined) out.textContent = label;
  return out;
}

function action(label, fn, cls = "kg-action") {
  const item = element("button", cls, label);
  item.type = "button";
  item.addEventListener("click", fn);
  return item;
}

function message(parent, caption, failed = false) {
  const line = element("div", "kg-message", caption);
  line.setAttribute("role", failed ? "alert" : "status");
  parent.replaceChildren(line);
}

function applyTheme(context, root) {
  const update = () => { root.dataset.kgTheme = context.ui.theme.get().appearance; };
  update();
  return context.events.on("theme.changed", update);
}

function target(node, go, cls) {
  if (!node.link) {
    const missing = element("span", cls + " kg-missing", node.label);
    missing.append(element("small", "", "待绑定"));
    return missing;
  }
  const btn = action("", () => go(node.link.to), cls);
  btn.append(element("span", "kg-name", node.label), element("span", "kg-arrow", "↗"));
  btn.lastElementChild.setAttribute("aria-hidden", "true");
  if (node.link.hint) btn.append(element("span", "kg-hint", node.link.hint));
  return btn;
}

// 所有按钮使用文本节点。笔记中的标题、说明和搜索内容都不作为 HTML 解释。
function groupView(parent, root, go, compact, expansion) {
  parent.replaceChildren();
  if (!root) {
    message(parent, "没有匹配的节点。换一个关键词试试。");
    return;
  }
  const groups = root.children;
  for (const branch of groups) {
    const block = element("section", "kg-branch");
    block.dataset.tone = branch.tone;
    const head = element("div", "kg-topic");
    head.append(target(branch, go, "kg-path"));
    const sub = element("div", "kg-leaves");
    const expanded = expansion.get(branch.id) ?? !compact;
    sub.hidden = !expanded || !branch.children.length;
    if (branch.children.length) {
      const toggle = action("", () => {
        sub.hidden = !sub.hidden;
        expansion.set(branch.id, !sub.hidden);
        syncToggle();
      }, "kg-count");
      const syncToggle = () => {
        toggle.textContent = branch.children.length + (sub.hidden ? " 篇 ＋" : " 篇 −");
        toggle.setAttribute("aria-expanded", String(!sub.hidden));
        toggle.setAttribute("aria-label", (sub.hidden ? "展开" : "收起") + branch.label + "的子节点");
      };
      syncToggle();
      head.append(toggle);
      const add = (box, child) => {
        const item = element("div", "kg-item");
        item.append(target(child, go, "kg-node"));
        if (child.children.length) {
          const list = element("div", "kg-next");
          for (const descendant of child.children) add(list, descendant);
          item.append(list);
        }
        box.append(item);
      };
      for (const child of branch.children) add(sub, child);
    }
    block.append(head, sub);
    parent.append(block);
  }
}

function connectionView(parent, data, go) {
  const diagram = element("div", "kg-connections");
  diagram.append(element("strong", "kg-center", data.center));
  const list = element("div", "kg-links");
  for (const edge of data.edges) {
    const row = action("", () => go(edge.to), "kg-line");
    row.append(element("span", "kg-reason", edge.why), element("span", "kg-edge", "→"),
      element("span", "kg-destination", edge.label));
    row.children[1].setAttribute("aria-hidden", "true");
    list.append(row);
  }
  diagram.append(list);
  parent.replaceChildren(diagram);
}

// 原生导图没有节点打开回调。仅对已配置且路径与导图一致的画布启用这一层。
// 不向画布添加 X6 节点，不修改笔记内容或保存布局。
export function routeNote(pathname) {
  return /^\/notes\/(memo_[a-z0-9_-]+)\/?$/i.exec(pathname)?.[1] ?? null;
}

export function isTap(start, end) {
  return !!start && start.pointerId === end.pointerId &&
    Math.hypot(end.clientX - start.clientX, end.clientY - start.clientY) <= 6;
}

function bindCanvas(canvas, viewport, tree, go, showPanel, mode) {
  const events = new AbortController();
  const signal = events.signal;
  const controls = element("div", "kg-native-tools");
  controls.setAttribute("role", "group");
  controls.setAttribute("aria-label", "图谱操作");
  const help = element("span", "kg-help");
  const decorated = new Map();
  let down = null;
  const stillHere = () => canvas.isConnected && routeNote(location.pathname) === tree.atlas.diagram;
  const change = action("", () => {
    mode.reading = !mode.reading;
    down = null;
    refresh();
  }, "kg-switch");
  const explore = action("浏览全部", () => showPanel(tree.atlas.diagram), "kg-explore");
  controls.append(help, explore, change);
  // X6会把画布放进尺寸超过视口的可滚动内容层。操作栏固定在滚动区域之外。
  viewport.after(controls);
  const match = target => {
    if (!mode.reading || !stillHere() || !(target instanceof Element)) return null;
    const cell = target.closest(CELL);
    if (!cell || !canvas.contains(cell)) return null;
    const node = tree.nodes.get(cell.getAttribute("data-cell-id"));
    return node?.link ? node : null;
  };
  function clean(cell, attrs) {
    delete cell.dataset.kgLink;
    for (const [name, value] of attrs) {
      if (value === null) cell.removeAttribute(name);
      else cell.setAttribute(name, value);
    }
    decorated.delete(cell);
  }
  function refresh() {
    controls.dataset.kgTheme = canvas.dataset.diagramAppearance;
    help.textContent = mode.reading ? "点节点打开笔记" : "正在编辑原图";
    change.textContent = mode.reading ? "编辑原图" : "返回阅读";
    change.setAttribute("aria-label", change.textContent);
    controls.dataset.mode = mode.reading ? "read" : "edit";
    for (const [cell, attrs] of decorated) {
      if (!canvas.contains(cell) || !match(cell)) clean(cell, attrs);
    }
    if (!mode.reading || !stillHere()) return;
    for (const cell of canvas.querySelectorAll(CELL)) {
      const node = match(cell);
      if (!node) continue;
      if (!decorated.has(cell)) {
        decorated.set(cell, ["role", "tabindex", "aria-label"].map(n => [n, cell.getAttribute(n)]));
      }
      cell.dataset.kgLink = "";
      cell.setAttribute("role", "link");
      cell.setAttribute("tabindex", "0");
      cell.setAttribute("aria-label", "打开笔记 " + node.label);
    }
  }
  const listen = (name, fn) => canvas.addEventListener(name, fn, { capture: true, signal });
  const stop = event => {
    event.stopImmediatePropagation();
    if (event.cancelable) event.preventDefault();
  };
  listen("pointerdown", event => {
    down = null;
    const node = match(event.target);
    if (!node || !event.isPrimary || event.button !== 0) return;
    down = { pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY, node };
    stop(event);
  });
  listen("pointercancel", () => { down = null; });
  listen("pointermove", event => {
    if (down && !isTap(down, event)) down = null;
  });
  listen("pointerleave", () => { down = null; });
  listen("pointerup", event => {
    const start = down;
    down = null;
    if (!start) return;
    const node = match(event.target);
    stop(event);
    if (node === start.node && isTap(start, event)) go(node.link.to);
  });
  for (const name of ["mousedown", "touchstart", "dblclick", "click"]) {
    listen(name, event => {
      const node = match(event.target);
      if (!node || (name === "mousedown" && event.button !== 0)) return;
      stop(event);
      if (name === "click" && event.detail === 0) go(node.link.to);
    });
  }
  listen("keydown", event => {
    const node = match(event.target);
    if (node && (event.key === "Enter" || event.key === " ")) {
      stop(event);
      if (!event.repeat) go(node.link.to);
    }
  });
  const observer = new MutationObserver(refresh);
  observer.observe(canvas, { childList: true, subtree: true, attributes: true,
    attributeFilter: ["data-cell-id", "data-diagram-appearance"] });
  refresh();
  return () => {
    events.abort();
    observer.disconnect();
    controls.remove();
    for (const [cell, attrs] of decorated) clean(cell, attrs);
  };
}

// 因切换笔记可以复用编辑区，跨页后仅对本次导航定位一次。
function revealStart(id, signal) {
  const match = () => routeNote(location.pathname) === id &&
    document.querySelector(".edgeever-note-rich-editor.tiptap");
  const observer = new MutationObserver(check);
  const timer = setTimeout(stop, 2500);
  function stop() {
    observer.disconnect();
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
  function check() {
    const editor = match();
    if (!editor) return;
    stop();
    requestAnimationFrame(() => {
      if (!signal.aborted && match() === editor) editor.scrollIntoView({ block: "start", behavior: "instant" });
    });
  }
  signal.addEventListener("abort", stop, { once: true });
  observer.observe(document.body, { subtree: true, childList: true });
  check();
}

function installCanvasReader(load, go, showPanel, report) {
  let mode;
  let current;
  let detach;
  let frame = 0;
  let closed = false;
  function clear() {
    detach?.();
    current = null;
    detach = null;
  }
  function update() {
    frame = 0;
    const id = routeNote(location.pathname);
    const canvas = id && document.querySelector(CANVAS);
    const viewport = canvas?.closest(VIEWPORT);
    if (current && current.id === id && current.canvas === canvas && current.viewport === viewport) return;
    clear();
    if (mode?.id !== id) mode = { id, reading: true };
    if (!viewport || closed) return;
    const request = { id, canvas, viewport };
    current = request;
    void load(id).then(tree => {
      if (current !== request || closed || !tree || !viewport.isConnected ||
        !viewport.contains(canvas) || routeNote(location.pathname) !== id) return;
      detach = bindCanvas(canvas, viewport, tree, go, showPanel, mode);
    }).catch(() => {
      if (current === request) report("导图链接暂时无法加载。可在知识图谱中刷新。");
    });
  }
  const schedule = () => { if (!frame && !closed) frame = requestAnimationFrame(update); };
  const observer = new MutationObserver(records => {
    if (current && (!current.viewport.isConnected || !current.viewport.contains(current.canvas) ||
      routeNote(location.pathname) !== current.id)) {
      schedule();
      return;
    }
    if (current) return;
    for (const record of records) {
      for (const child of record.addedNodes) {
        if (child.nodeType === 1 && (child.matches(CANVAS) || child.querySelector(CANVAS))) {
          schedule();
          return;
        }
      }
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  window.addEventListener("popstate", schedule);
  schedule();
  return {
    reload() { clear(); schedule(); },
    close() {
      closed = true;
      observer.disconnect();
      window.removeEventListener("popstate", schedule);
      cancelAnimationFrame(frame);
      clear();
    },
  };
}

function renderTree(container, tree, go, showPanel, view, refresh) {
  const { root, atlas } = tree;
  const compact = !refresh;
  const restoreFocus = container.querySelector(".kg-search") === document.activeElement;
  const top = element("div", "kg-top");
  const headline = compact ? element("div", "kg-title", atlas.name)
    : target(root, go, "kg-title kg-root-link");
  const actions = element("div", "kg-actions");
  if (compact) actions.append(action("展开与搜索", () => showPanel(atlas.diagram)));
  if (refresh) actions.append(action("刷新", refresh));
  actions.append(action("打开原图", () => go(atlas.diagram)));
  top.append(headline, actions);
  const body = element("div", "kg-tree");
  container.replaceChildren(top);
  if (!compact) {
    const search = element("input", "kg-search");
    search.type = "search";
    search.value = view.query;
    search.placeholder = "搜索专题或笔记";
    search.setAttribute("aria-label", search.placeholder);
    search.addEventListener("input", () => {
      view.query = search.value;
      groupView(body, searchTree(root, view.query), go, false, view.expansion);
    });
    container.append(search);
    if (restoreFocus) search.focus({ preventScroll: true });
  }
  container.append(body);
  groupView(body, searchTree(root, view.query), go, compact, view.expansion);
  if (!root.children.length) message(body, "这张导图还没有分支。");
}

export default {
  activate(context) {
    const life = new AbortController();
    const { signal } = life;
    const watchers = new Set();
    // 仅在此客户端的本次运行内保留展开状态。不将阅读进度或查询写回笔记。
    const expansions = new Map();
    let catalogs;
    let navigation;
    let busy = false;
    const report = text => context.ui.showNotice(text);
    const go = async id => {
      if (signal.aborted || busy) return;
      busy = true;
      navigation?.abort();
      navigation = new AbortController();
      try {
        await context.ui.openNote(id);
        if (!signal.aborted) revealStart(id, navigation.signal);
      } catch {
        if (!signal.aborted) report("无法打开这篇笔记。请检查笔记是否仍在当前知识库中。");
      } finally {
        busy = false;
      }
    };
    const showPanel = async id => {
      try {
        await context.ui.panels.open(PANEL, { state: id ? { diagram: id } : null });
      } catch {
        if (!signal.aborted) report("图谱面板没有打开，请刷新当前页面。");
      }
    };
    const inventory = () => {
      if (!catalogs) {
        const pending = findAtlases(context);
        catalogs = pending;
        pending.catch(() => { if (catalogs === pending) catalogs = null; });
      }
      return catalogs;
    };
    const connect = async atlas => {
      const { diagram } = await context.diagrams.get(atlas.diagram);
      return connectTree(atlas, diagram);
    };
    const load = async id => {
      const atlas = (await inventory()).get(id);
      return atlas ? connect(atlas) : null;
    };
    const canvas = installCanvasReader(load, go, showPanel, report);
    const invalidate = () => {
      catalogs = null;
      canvas.reload();
      for (const cb of watchers) cb();
    };

    // 异步结果只允许写入最近一次挂载，切换笔记或停用后旧请求不再更新界面。
    function mount(container, render, subscribe) {
      const root = element("div", "ee-kg");
      const cleanupTheme = applyTheme(context, root);
      container.replaceChildren(root);
      let revision = 0;
      const reload = () => {
        const request = ++revision;
        const active = () => request === revision && !signal.aborted;
        void render(root, active).catch(() => {
          if (active()) {
            message(root, "图谱暂不可用。请核对绑定的导图和笔记，或使用正文中的链接。", true);
            root.append(action("重新加载", invalidate));
          }
        });
      };
      if (subscribe) watchers.add(reload);
      reload();
      return () => {
        revision++;
        watchers.delete(reload);
        cleanupTheme();
        root.remove();
      };
    }

    const removeAtlas = context.editor.embeds.register({
      type: "atlas",
      mount(container, embed) {
        return mount(container, async (root, active) => {
          const tree = await connect(readAtlas(embed.data));
          if (!active()) return;
          const id = tree.atlas.diagram;
          if (!expansions.has(id)) expansions.set(id, new Map());
          renderTree(root, tree, go, showPanel, { query: "", expansion: expansions.get(id) });
        }, true);
      },
    });
    const removeLinks = context.editor.embeds.register({
      type: "connections",
      mount(container, embed) {
        return mount(container, async root => {
          connectionView(root, readNeighbors(embed.data), go);
        }, false);
      },
    });
    const removePanel = context.ui.panels.register({
      id: PANEL, title: "知识图谱", purpose: "dashboard", presentation: "fullscreen",
      mount(container, panel) {
        panel.shell.set({ header: { title: "知识图谱", description: null } });
        let chosen = panel.state?.diagram;
        const view = { query: "", expansion: new Map() };
        return mount(container, async (root, active) => {
          const all = await inventory();
          if (!active()) return;
          if (!all.size) {
            message(root, "还没有绑定的导图。请在地图笔记中添加图谱块和“图谱导航”标签。");
            root.append(action("刷新", invalidate));
            return;
          }
          if (!all.has(chosen)) chosen = all.keys().next().value;
          if (view.diagram !== chosen) {
            view.diagram = chosen;
            view.query = "";
            view.expansion.clear();
          }
          const tree = await connect(all.get(chosen));
          if (!active()) return;
          renderTree(root, tree, go, showPanel, view, invalidate);
          if (all.size > 1) {
            const select = element("select", "kg-choose");
            select.setAttribute("aria-label", "选择图谱");
            for (const map of all.values()) select.add(new Option(map.name, map.diagram));
            select.value = chosen;
            select.addEventListener("change", () => { chosen = select.value; invalidate(); });
            root.prepend(select);
          }
        }, true);
      },
    });
    const item = context.ui.sidebar.registerItem({
      id: "map", label: "知识图谱", icon: "network", onClick: () => showPanel(),
    });
    const listeners = [
      context.events.on("note.created", invalidate),
      context.events.on("note.updated", invalidate),
      context.events.on("note.deleted", invalidate),
      context.events.on("workspace.synced", event => {
        if (event.changed || event.bootstrapped) invalidate();
      }),
    ];
    // 固定提交的原始文件可能以纯文本返回。样式随入口加载，停用时一并释放。
    const style = element("style", "", STYLES);
    style.dataset.edgeeverPluginStyle = context.pluginId;
    document.head.append(style);
    return () => {
      style.remove();
      life.abort();
      navigation?.abort();
      for (const remove of listeners) remove();
      canvas.close();
      item.dispose();
      removePanel();
      removeLinks();
      removeAtlas();
      watchers.clear();
      expansions.clear();
      catalogs = null;
    };
  },
};

const STYLES = `
/* 颜色只作用于插件自身。保留宿主排版和原生画布的主题。 */
.ee-kg, .kg-native-tools {
  --kg-ink: #182e3b;
  --kg-dim: #495f6c;
  --kg-area: #fff;
  --kg-border: #d9e3e9;
  --kg-focus: #136e92;
  --kg-color: #0b776f;
  --kg-soft: color-mix(in srgb, var(--kg-color) 9%, var(--kg-area));
  box-sizing: border-box;
  color: var(--kg-ink);
  font: 400 14px/1.48 system-ui, "PingFang SC", "Microsoft YaHei", sans-serif;
  letter-spacing: normal;
  overflow-wrap: anywhere;
  text-align: left;
}
.ee-kg[data-kg-theme="dark"], .kg-native-tools[data-kg-theme="dark"] {
  --kg-ink: #eef3f6;
  --kg-dim: #b8cbd6;
  --kg-area: #1e2429;
  --kg-border: #41515b;
  --kg-focus: #84d9fd;
  --kg-color: #71decb;
}
.ee-kg {
  container-type: inline-size;
  width: 100%;
  max-width: 1180px;
  margin: 0 auto;
  padding: 16px;
  text-indent: 0;
}
.ee-kg *, .kg-native-tools * {
  box-sizing: border-box;
  min-width: 0;
}
.ee-kg [hidden] { display: none !important; }
.ee-kg button, .kg-native-tools button {
  color: inherit;
  white-space: normal;
  font: inherit;
  text-align: inherit;
  cursor: pointer;
  appearance: none;
  border: 0;
  background: none;
  border-radius: 9px;
  min-height: 38px;
  margin: 0;
}
.ee-kg button:focus-visible, .kg-native-tools button:focus-visible,
.ee-kg input:focus-visible, .ee-kg select:focus-visible {
  outline: 2px solid var(--kg-focus);
  outline-offset: 2px;
}
.ee-kg .kg-top, .ee-kg .kg-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.ee-kg .kg-top { justify-content: space-between; margin-bottom: 14px; }
.ee-kg .kg-title { font-weight: 650; font-size: 17px; line-height: 1.5; }
.ee-kg .kg-root-link { display: flex; gap: 6px; align-items: center; padding: 3px 6px; }
.ee-kg .kg-action, .ee-kg .kg-choose {
  padding: 7px 12px;
  color: var(--kg-dim);
  border: 1px solid var(--kg-border);
  background: var(--kg-area);
  border-radius: 9px;
  font-size: 13px;
}
.ee-kg .kg-search, .ee-kg .kg-choose {
  width: 100%;
  margin: 0 0 14px;
  color: var(--kg-ink);
  background: var(--kg-area);
  border: 1px solid var(--kg-border);
  border-radius: 10px;
  min-height: 42px;
  font-size: 15px;
  padding: 8px 12px;
}
.ee-kg .kg-message { color: var(--kg-dim); padding: 14px 0; }
.ee-kg .kg-search::placeholder { color: var(--kg-dim); }
.ee-kg .kg-tree { display: grid; gap: 0; }
.ee-kg .kg-branch {
  --kg-soft: color-mix(in srgb, var(--kg-color) 10%, var(--kg-area));
  position: relative;
  padding: 6px 0 6px 24px;
  display: grid;
  grid-template-columns: minmax(180px, 29%) minmax(0, 1fr);
  column-gap: 30px;
  align-items: center;
}
.ee-kg .kg-branch[data-tone="1"] { --kg-color: #2464a1; }
.ee-kg .kg-branch[data-tone="2"] { --kg-color: #7750ac; }
.ee-kg .kg-branch[data-tone="3"] { --kg-color: #995612; }
.ee-kg .kg-branch[data-tone="4"] { --kg-color: #ad4854; }
.ee-kg[data-kg-theme="dark"] .kg-branch[data-tone="1"] { --kg-color: #93c7fa; }
.ee-kg[data-kg-theme="dark"] .kg-branch[data-tone="2"] { --kg-color: #c6acff; }
.ee-kg[data-kg-theme="dark"] .kg-branch[data-tone="3"] { --kg-color: #ffc97b; }
.ee-kg[data-kg-theme="dark"] .kg-branch[data-tone="4"] { --kg-color: #ffabb2; }
.ee-kg .kg-branch::before {
  content: "";
  position: absolute;
  left: 4px;
  top: 0;
  bottom: 0;
  border-left: 1.5px solid var(--kg-border);
}
.ee-kg .kg-branch:last-child::before { bottom: 50%; }
.ee-kg .kg-branch::after {
  content: "";
  position: absolute;
  left: 4px;
  top: 50%;
  width: 20px;
  border-top: 2px solid var(--kg-color);
}
.ee-kg .kg-topic {
  background: var(--kg-soft);
  border-radius: 13px;
  display: flex;
  align-items: stretch;
}
.ee-kg .kg-path, .ee-kg .kg-node {
  display: grid;
  grid-template-columns: minmax(0,1fr) auto;
  align-items: center;
  column-gap: 6px;
  width: 100%;
  padding: 10px 12px;
  font-size: 15px;
  line-height: 1.4;
  border-radius: 11px;
}
.ee-kg .kg-path { color: var(--kg-color); }
.ee-kg .kg-name { font-weight: 600; }
.ee-kg .kg-hint { grid-column: 1 / -1; margin-top: 4px; color: var(--kg-dim); font-size: 13px; }
.ee-kg .kg-arrow { color: var(--kg-color); font-size: 15px; font-weight: 500; }
.ee-kg .kg-count {
  flex-shrink: 0;
  text-align: center;
  padding: 6px 11px;
  min-width: 50px;
  border-radius: 0 12px 12px 0;
  color: var(--kg-color);
  font-size: 13px;
  border-left: 1px solid color-mix(in srgb, var(--kg-color) 25%, transparent);
}
.ee-kg .kg-leaves {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 5px;
  position: relative;
  padding-left: 10px;
  border-left: 2px solid color-mix(in srgb, var(--kg-color) 45%, var(--kg-area));
}
.ee-kg .kg-leaves:not([hidden])::before {
  content: "";
  height: 2px;
  position: absolute;
  left: -32px;
  width: 30px;
  top: 50%;
  background: color-mix(in srgb, var(--kg-color) 45%, var(--kg-area));
}
.ee-kg .kg-branch:has(.kg-leaves[hidden]) .kg-topic { grid-column: 1 / -1; }
.ee-kg .kg-node { background: color-mix(in srgb, var(--kg-color) 5%, var(--kg-area)); min-height: 48px; }
.ee-kg .kg-next { border-left: 1px solid var(--kg-border); margin: 6px 0 0 12px; padding-left: 7px; }
.ee-kg .kg-next .kg-item { margin-block: 4px; }
.ee-kg .kg-missing { color: var(--kg-dim); border: 1px dashed var(--kg-border); }
.ee-kg .kg-connections {
  display: grid;
  grid-template-columns: minmax(110px, 27%) minmax(0, 1fr);
  align-items: center;
  column-gap: 24px;
}
.ee-kg .kg-center {
  position: relative;
  padding: 15px 10px;
  color: var(--kg-color);
  background: var(--kg-soft);
  border-radius: 12px;
  font-size: 16px;
  font-weight: 650;
  text-align: center;
}
.ee-kg .kg-center::after {
  content: "";
  position: absolute;
  width: 24px;
  right: -24px;
  top: 50%;
  border-top: 2px solid var(--kg-color);
}
.ee-kg .kg-links { display: grid; gap: 5px; padding-left: 11px; border-left: 2px solid var(--kg-color); }
.ee-kg .kg-line {
  display: grid;
  grid-template-columns: minmax(0,1fr) 20px minmax(0,1fr);
  align-items: center;
  gap: 8px;
  padding: 4px 8px;
  min-height: 50px;
  font-size: 15px;
}
.ee-kg .kg-reason { color: var(--kg-dim); }
.ee-kg .kg-edge { color: var(--kg-color); text-align: center; }
.ee-kg .kg-destination {
  text-align: center;
  color: var(--kg-color);
  background: var(--kg-soft);
  border-radius: 9px;
  padding: 9px 6px;
  font-weight: 600;
}
.ee-kg button:hover, .kg-native-tools button:hover {
  background: color-mix(in srgb,var(--kg-color) 16%,var(--kg-area));
}
.ee-kg .kg-line:hover .kg-destination, .ee-kg .kg-node:hover .kg-name,
.ee-kg .kg-path:hover .kg-name { text-decoration: underline; text-underline-offset: 3px; }
.kg-native-tools {
  position: absolute;
  z-index: 12;
  top: 12px;
  right: 14px;
  display: flex;
  padding: 3px;
  gap: 3px;
  border-radius: 12px;
  border: 1px solid var(--kg-border);
  background: var(--kg-area);
  box-shadow: 0 3px 10px rgb(0 0 0 / .08);
}
.kg-native-tools button { padding: 7px 11px; font-size: 13px; font-weight: 550; min-height: 34px; }
.kg-native-tools .kg-help {
  align-self: center;
  padding: 0 10px;
  font-size: 12px;
  color: var(--kg-dim);
  border-right: 1px solid var(--kg-border);
}
@media (max-width: 620px) {
  .kg-native-tools { top: 7px; right: 7px; }
  .kg-native-tools .kg-help { display: none; }
}
.kg-native-tools .kg-switch { color: var(--kg-color); background: var(--kg-soft); }
.edgeever-diagram-canvas .x6-node[data-kg-link],
.edgeever-diagram-canvas .x6-node[data-kg-link] * { cursor: pointer !important; }
.edgeever-diagram-canvas .x6-node[data-kg-link]:is(:hover,:focus-visible) text { text-decoration: underline; }
.edgeever-diagram-canvas .x6-node[data-kg-link]:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
@container (max-width: 720px) {
  .ee-kg .kg-branch { grid-template-columns: minmax(0, 1fr); padding: 6px 0 6px 17px; }
  .ee-kg .kg-branch::after { width: 13px; top: 31px; }
  .ee-kg .kg-branch:last-child::before { height: 31px; }
  .ee-kg .kg-leaves { padding: 7px 0 0 11px; margin-left: 15px; }
  .ee-kg .kg-leaves:not([hidden])::before { display: none; }
  .ee-kg .kg-title { width: 100%; font-size: 16px; }
  .ee-kg .kg-path, .ee-kg .kg-node { font-size: 14px; }
}
@container (max-width: 520px) {
  .ee-kg .kg-connections { grid-template-columns: minmax(0, 1fr); gap: 8px; }
  .ee-kg .kg-center { justify-self: start; padding: 8px 12px; font-size: 15px; }
  .ee-kg .kg-center::after { display: none; }
  .ee-kg .kg-links { margin-left: 11px; padding-left: 3px; gap: 2px; }
  .ee-kg .kg-line { padding: 3px 0 3px 7px; gap: 3px; font-size: 14px; }
  .ee-kg .kg-leaves { grid-template-columns: minmax(0, 1fr); }
  .ee-kg .kg-search { font-size: 16px; }
}
@media (pointer: coarse) {
  .ee-kg button, .kg-native-tools button { min-height: 44px; }
}
`;
