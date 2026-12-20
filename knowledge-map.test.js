import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import plugin, {
  readAtlas, readNeighbors, connectTree, searchTree, findAtlases, routeNote, isTap,
} from "./main.js";

const manifest = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8"));
const atlas = {
  v: 1, name: "阅读路线", diagram: "memo_tree",
  bindings: [
    { node: "base", to: "memo_start" },
    { node: "left", to: "memo_left" },
    { node: "right", to: "memo_right" },
    { node: "leaf", to: "memo_book", hint: "Essay 读后笔记" },
  ],
};
const graph = {
  kind: "mind-map",
  nodes: [
    { id: "left", parentId: "base", label: "同名" },
    { id: "leaf", parentId: "right", label: "一篇文章" },
    { id: "right", parentId: "base", label: "同名" },
    { id: "extra", parentId: "left", label: "新节点" },
    { id: "base", parentId: null, label: "阅读" },
  ],
};

test("只申请读取、导航、面板、嵌入和提示权限", () => {
  assert.equal(manifest.apiVersion, "2");
  assert.equal(typeof plugin.activate, "function");
  assert.deepEqual([...manifest.permissions].sort(),
    ["notes:read", "ui:embeds", "ui:navigation", "ui:notices", "ui:panels"]);
  assert.equal(manifest.networkHosts, undefined);
});

test("按节点标识连接，兼容重名、改名、子节点在前和新建未绑定节点", () => {
  const data = structuredClone(graph);
  const { root, nodes } = connectTree(readAtlas(atlas), data);
  assert.deepEqual(root.children.map(n => n.link.to), ["memo_left", "memo_right"]);
  assert.equal(nodes.get("extra").link, undefined);
  assert.deepEqual(data, graph);
  data.nodes[1].label = "新名称";
  assert.equal(connectTree(readAtlas(atlas), data).nodes.get("leaf").link.to, "memo_book");
});

test("筛选保留父子路径、颜色及匹配专题的后代", () => {
  const { root } = connectTree(readAtlas(atlas), graph);
  assert.equal(searchTree(root, " "), root);
  const result = searchTree(root, " ESSay  笔记 ");
  assert.equal(result.children.length, 1);
  assert.equal(result.children[0].tone, root.children[1].tone);
  assert.equal(result.children[0].children[0].id, "leaf");
  assert.deepEqual(searchTree(root, "同名").children, root.children);
  assert.equal(searchTree(root, "没有结果"), null);
});

test("缺根、重根、重复节点、环和孤立分支会显式报错", () => {
  const config = readAtlas(atlas);
  const check = (nodes, re) => assert.throws(() => connectTree(config, { ...graph, nodes }), re);
  check([...graph.nodes, graph.nodes[0]], /重复/);
  check([...graph.nodes, { id: "r", label: "另一个根" }], /多个根/);
  check(graph.nodes.filter(n => n.id !== "right"), /父节点/);
  check(graph.nodes.map(n => n.id === "base" ? { ...n, parentId: "leaf" } : n), /缺少根/);
  check(graph.nodes.map(n => n.id === "right" ? { ...n, parentId: "leaf" } : n), /环/);
  assert.throws(() => connectTree(config, { ...graph, kind: "flowchart" }), /思维导图/);
});

test("拒绝重复目标、无理由的关联、URL与非笔记标识", () => {
  assert.throws(() => readAtlas({ ...atlas, bindings: [...atlas.bindings, atlas.bindings[0]] }), /多个目标/);
  for (const value of ["https://example.org", "memo_book/other", "memo_", "memo_a?x", null]) {
    assert.throws(() => readAtlas({ ...atlas, diagram: value }), /配置/);
    assert.throws(() => readAtlas({ ...atlas, bindings: [{ node: "base", to: value }] }), /目标/);
  }
  const edge = { to: "memo_test", why: "补充案例", label: "阅读" };
  const links = { v: 1, center: "主题", edges: [edge] };
  assert.equal(readNeighbors(links).edges[0].to, "memo_test");
  assert.throws(() => readNeighbors({ ...links, edges: [edge, edge] }), /重复/);
  assert.throws(() => readNeighbors({ ...links, edges: [{ ...edge, why: "" }] }), /不完整/);
});

function workspace(attrs, offsets) {
  return {
    pluginId: manifest.id,
    notes: {
      async query({ tags, offset, limit }) {
        assert.deepEqual(tags, ["图谱导航"]);
        assert.equal(limit, 200);
        offsets.push(offset);
        return offset === 0 ? { notes: [], nextOffset: 200 } : {
          notes: [{ kind: "mind-map", id: "memo_tree" }, { kind: "text", id: "memo_index" }],
          nextOffset: null,
        };
      },
      async get(id) {
        assert.equal(id, "memo_index");
        return { contentJson: { content: [
          { type: "paragraph" },
          { type: "edgeeverPluginEmbed", attrs: { pluginId: "another", type: "atlas" } },
          ...attrs.map(a => ({ type: "edgeeverPluginEmbed", attrs: a })),
        ] } };
      },
    },
  };
}

test("标签筛选允许中间空页，仅读取本插件的图谱块", async () => {
  const offsets = [];
  const attrs = { pluginId: manifest.id, type: "atlas", dataJson: JSON.stringify(atlas) };
  const result = await findAtlases(workspace([attrs], offsets));
  assert.deepEqual(offsets, [0, 200]);
  assert.equal(result.size, 1);
  assert.equal(result.get("memo_tree").bindings.get("leaf").to, "memo_book");
  await assert.rejects(findAtlases(workspace([attrs, attrs], [])), /多个导航来源/);
  await assert.rejects(findAtlases({ notes: { query: () => ({ notes: [], nextOffset: 0 }) } }), /分页/);
});

test("路由只匹配当前笔记，拖动及换指不算点击", () => {
  assert.equal(routeNote("/notes/memo_tree/"), "memo_tree");
  for (const path of ["/", "/share/memo_tree", "/notes/memo_tree/a", "/notes/other"]) {
    assert.equal(routeNote(path), null);
  }
  const a = { pointerId: 1, clientX: 0, clientY: 0 };
  assert.equal(isTap(a, { ...a, clientX: 6 }), true);
  assert.equal(isTap(a, { ...a, clientX: 5, clientY: 5 }), false);
  assert.equal(isTap(a, { ...a, pointerId: 2 }), false);
  assert.equal(isTap(null, a), false);
});
