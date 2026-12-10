import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  addDownstreamNode,
  addUpstreamNode,
  decodeLabel,
  deleteNode,
  encodeLabel,
  generateNextNodeId,
  getNodeInfo,
  getPivotNode,
  isFlowchart,
  parseFlowchartNodes,
  setPivotNode,
  updateNodeLabel,
} from "../shared/flowchart-editor.mjs";

describe("flowchart-editor pure Mermaid manipulator", () => {
  it("detects flowchart / graph diagrams and leaves non-flowcharts untouched", () => {
    for (const valid of [
      "flowchart TD\n  A --> B",
      "flowchart TB\n  A --> B",
      "flowchart LR\n  A --> B",
      "flowchart RL\n  A --> B",
      "flowchart BT\n  A --> B",
      "flowchart\n  A --> B",
      "graph TD\n  A --> B",
      "graph LR\n  A --> B",
      "%% leading comment\nflowchart TD\n  Q0((\"中心\"))",
      "---\ntitle: Demo\n---\nflowchart TD\n  Q0((\"中心\"))",
    ]) {
      assert.equal(isFlowchart(valid), true, `Expected flowchart: ${valid}`);
    }

    for (const nonFlow of [
      "",
      "   ",
      "sequenceDiagram\n  A->>B: hello",
      "erDiagram\n  USER ||--o{ ORDER : places",
      "stateDiagram-v2\n  [*] --> Idle",
      "classDiagram\n  Animal <|-- Duck",
      "gitGraph\n  commit",
      "gantt\n  title Plan",
      "mindmap\n  root((Idea))",
    ]) {
      assert.equal(isFlowchart(nonFlow), false, `Expected non-flowchart: ${nonFlow}`);
      assert.equal(updateNodeLabel(nonFlow, "A", "New"), nonFlow);
      assert.equal(addUpstreamNode(nonFlow, "A", "Up"), nonFlow);
      assert.equal(addDownstreamNode(nonFlow, "A", "Down"), nonFlow);
      assert.equal(deleteNode(nonFlow, "A"), nonFlow);
      assert.equal(setPivotNode(nonFlow, "A"), nonFlow);
    }
  });

  it("parses shapes accurately and preserves exact shapes when updating Chinese/punctuated labels", () => {
    const src = [
      "flowchart TD",
      '  Q0(("核心问题<br/>(v1)"))',
      '  Q1["前置：为什么会这样？"] -->|"依赖"| Q0',
      '  Q0 -->|"衍生"| Q2("圆角节点 [详情]")',
      '  Q0 -.-> Q3{"是否成立？"}',
      "  Q4((未加引号圆)) --> Q1",
      '  Q5((("三层双圆心"))) --> Q0',
      '  Q6["带样式"]:::accent --> Q2',
    ].join("\n");

    const nodes = parseFlowchartNodes(src);
    const byId = new Map(nodes.map((n) => [n.id, n]));
    assert.equal(byId.get("Q0")?.shape, "circle");
    assert.equal(byId.get("Q0")?.label, "核心问题<br/>(v1)");
    assert.equal(byId.get("Q1")?.shape, "rect");
    assert.equal(byId.get("Q2")?.shape, "rounded");
    assert.equal(byId.get("Q3")?.shape, "diamond");
    assert.equal(byId.get("Q4")?.shape, "circle");
    assert.equal(byId.get("Q4")?.label, "未加引号圆");
    assert.equal(byId.get("Q5")?.shape, "double-circle");
    assert.equal(byId.get("Q6")?.shape, "rect");

    // Update double-paren center node Q0 with Chinese punctuation, quotes, colons, brackets, <br/>
    const updatedQ0 = updateNodeLabel(src, "Q0", '新核心："为什么" (v2): [关键]<br/>第二行');
    assert.match(
      updatedQ0,
      /Q0\(\("新核心：#quot;为什么#quot; \(v2\): \[关键\]<br\/>第二行"\)\)/,
    );
    // Downstream bare reference `Q0 -->|"衍生"|` must remain bare Q0
    assert.match(updatedQ0, /Q0 -->\|"衍生"\| Q2/);
    assert.equal(getNodeInfo(updatedQ0, "Q0")?.label, '新核心："为什么" (v2): [关键]<br/>第二行');

    // Update inline-declared rounded node Q2, diamond Q3, unquoted circle Q4, triple-paren Q5, class-suffixed Q6
    let next = updateNodeLabel(updatedQ0, "Q2", "更新后的圆角 (OK)");
    next = updateNodeLabel(next, "Q3", "分支：成立 / 否决?");
    next = updateNodeLabel(next, "Q4", "已加引号圆 [安全]");
    next = updateNodeLabel(next, "Q5", "新三层圆心");
    next = updateNodeLabel(next, "Q6", "保留 class 后缀");

    assert.match(next, /Q2\("更新后的圆角 \(OK\)"\)/);
    assert.match(next, /Q3\{"分支：成立 \/ 否决\?"\}/);
    assert.match(next, /Q4\(\("已加引号圆 \[安全\]"\)\)/);
    assert.match(next, /Q5\(\(\("新三层圆心"\)\)\)/);
    assert.match(next, /Q6\["保留 class 后缀"\]:::accent/);
  });

  it("upgrades bare node references cleanly when editing label and handles encode/decode", () => {
    assert.equal(encodeLabel('A "B"\nC'), '"A #quot;B#quot;<br/>C"');
    assert.equal(decodeLabel('"A #quot;B#quot;<br/>C"'), 'A "B"<br/>C');

    const bare = "flowchart LR\n  A --> B\n  B --> C";
    const updated = updateNodeLabel(bare, "B", "中间步骤 (1)");
    assert.equal(updated, 'flowchart LR\n  A --> B["中间步骤 (1)"]\n  B --> C');
  });

  it("generates collision-free Q<max+1> or N<max+1> IDs and adds upstream/downstream nodes", () => {
    const qGraph = [
      "flowchart TD",
      '  subgraph Q3["已有分区"]',
      '    Q0(("主问题"))',
      "  end",
      '  Q1["问题一"] --> Q0',
      "  style Q0 stroke:#f59e0b",
    ].join("\n");

    // Q0, Q1 exist; Q3 is a subgraph ID -> maxQ=1 so Q2 is free
    assert.equal(generateNextNodeId(qGraph), "Q2");
    const withUp = addUpstreamNode(qGraph, "Q0", "前置依赖：数据来源 (A/B)", "前置依赖");
    assert.match(withUp, /  Q2\["前置依赖：数据来源 \(A\/B\)"\]\n  Q2 -->\|"前置依赖"\| Q0/);
    // Inserted before trailing style directive
    assert.ok(withUp.indexOf("Q2 -->|") < withUp.indexOf("style Q0"));

    // Next ID skips subgraph Q3 and allocates Q4
    assert.equal(generateNextNodeId(withUp), "Q4");
    const withDown = addDownstreamNode(withUp, "Q0", "衍生假设：性能瓶颈", "待验证", true);
    assert.match(withDown, /  Q4\["衍生假设：性能瓶颈"\]\n  Q0 -.->\|"待验证"\| Q4/);

    // Without edge label
    const withUnlabeled = addDownstreamNode(withDown, "Q4", "子任务");
    assert.match(withUnlabeled, /  Q5\["子任务"\]\n  Q4 --> Q5/);

    // Non-Q graph falls back to N<max+1>
    const nonQ = 'flowchart LR\n  Start["开始"] --> End["结束"]';
    assert.equal(generateNextNodeId(nonQ), "N1");
    const withN1 = addDownstreamNode(nonQ, "Start", "中间节点", "下一步", false);
    assert.match(withN1, /N1\["中间节点"\]\n  Start -->\|"下一步"\| N1/);
    assert.equal(generateNextNodeId(withN1), "N2");
  });

  it("deletes nodes and prunes incident edges while preserving unrelated lines, subgraphs, and partner declarations", () => {
    const src = [
      "flowchart TD",
      "  %% PIVOT: Q1",
      "  %% keep this comment",
      '  subgraph Core["核心区"]',
      '    Q0(("中心问题"))',
      "  end",
      '  Q1["待删节点"] -->|"因果"| Q0',
      '  Q2["前置节点"] --> Q1',
      '  Q1 -.->|"弱关联"| Q3["仅内联声明的下游"]',
      "  Q2 --> Q0",
      "  style Q1 fill:#fee",
      "  style Q0 fill:#eef",
      "  classDef hl stroke:#f00",
      "  class Q1,Q0 hl",
    ].join("\n");

    const deleted = deleteNode(src, "Q1");

    // Q1 and all its edges/style/pivot are removed
    assert.doesNotMatch(deleted, /\bQ1\b/);
    assert.equal(getPivotNode(deleted), null);

    // Unrelated lines, comment, subgraph, Q0, Q2, Q2-->Q0, style Q0, class Q0 hl are preserved
    assert.match(deleted, /%% keep this comment/);
    assert.match(deleted, /subgraph Core\["核心区"\]/);
    assert.match(deleted, /Q0\(\("中心问题"\)\)/);
    assert.match(deleted, /Q2\["前置节点"\]/);
    assert.match(deleted, /Q2 --> Q0/);
    assert.match(deleted, /style Q0 fill:#eef/);
    assert.match(deleted, /class Q0 hl/);

    // Q3 was only declared inline on Q1 -.-> Q3["..."]; its declaration is preserved!
    assert.match(deleted, /Q3\["仅内联声明的下游"\]/);
  });

  it("handles chained edges and ampersand groups cleanly on deleteNode", () => {
    const chained = [
      "flowchart LR",
      '  A["一"] --> B["二"] --> C["三"]',
      '  D["四"] & B --> E["五"]',
    ].join("\n");

    const afterDeleteB = deleteNode(chained, "B");
    assert.doesNotMatch(afterDeleteB, /\bB\b/);
    assert.match(afterDeleteB, /A\["一"\]/);
    assert.match(afterDeleteB, /C\["三"\]/);
    assert.match(afterDeleteB, /D\["四"\] --> E\["五"\]/);
  });

  it("reads, sets, replaces, and clears the single canonical %% PIVOT marker", () => {
    const base = 'flowchart TD\n  Q0(("主问题"))\n  Q1["子问题"] --> Q0';
    assert.equal(getPivotNode(base), null);

    const p0 = setPivotNode(base, "Q0");
    assert.equal(getPivotNode(p0), "Q0");
    assert.equal((p0.match(/%%\s*PIVOT\s*:/gi) || []).length, 1);
    assert.match(p0, /^flowchart TD\n  %% PIVOT: Q0\n/);

    // Switching replaces previous marker (even if multiple stale ones existed)
    const duplicated = `${p0}\n  %% PIVOT: Q99`;
    const p1 = setPivotNode(duplicated, "Q1");
    assert.equal(getPivotNode(p1), "Q1");
    assert.equal((p1.match(/%%\s*PIVOT\s*:/gi) || []).length, 1);

    // Clearing removes all %% PIVOT lines
    const cleared = setPivotNode(p1, null);
    assert.equal(getPivotNode(cleared), null);
    assert.equal((cleared.match(/%%\s*PIVOT\s*:/gi) || []).length, 0);
  });
});
