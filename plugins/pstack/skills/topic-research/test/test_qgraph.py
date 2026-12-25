#!/usr/bin/env python3
"""Unit and end-to-end vault tests for ops/qgraph.py + ops/quick.py integration.

Zero real network calls; all ops/quick.py search channels are mocked cleanly.
"""
from __future__ import annotations

import io
import json
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from unittest import mock

OPS_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "scripts", "ops"))
if OPS_DIR not in sys.path:
    sys.path.insert(0, OPS_DIR)

import _core as core
import qgraph
import quick


def _run_qgraph(argv: list[str]) -> tuple[int, dict]:
    buf = io.StringIO()
    with redirect_stdout(buf):
        code = qgraph.main(argv)
    return code, json.loads(buf.getvalue())


def _run_quick(argv: list[str]) -> tuple[int, dict]:
    buf = io.StringIO()
    with redirect_stdout(buf):
        code = quick.main(argv)
    return code, json.loads(buf.getvalue())


SAMPLE_GRAPH = """flowchart TD
  %% PIVOT: Q5
  Q1["128K 长上下文下显存带宽瓶颈在哪里？"] -->|"前置约束"| Q0(("高并发推理应选 vLLM 还是 SGLang？"))
  Q2["多轮对话前缀复用率有多高？"] -->|"业务前提"| Q0
  Q0 -->|"核心机制"| Q3["PagedAttention 与 RadixAttention 差异？"]
  Q0 -->|"性能对比"| Q4["H100 实测吞吐与首字延迟如何？"]
  Q0 -.->|"边缘风险"| Q5["分布式多机缓存一致性怎么保障？"]
"""


class QuestionGraphTests(unittest.TestCase):
    def setUp(self):
        core.WARNINGS.clear()
        core.CALLS.clear()
        self._env_patcher = mock.patch.dict(
            os.environ,
            {"MOYU_VAULT_ROOT": "", "MOYU_CORPUS_ROOT": ""},
            clear=False,
        )
        self._env_patcher.start()
        self.addCleanup(self._env_patcher.stop)
        self.tmp = tempfile.TemporaryDirectory(prefix="qgraph-test-")
        self.store = os.path.join(self.tmp.name, "kv-cache-vault")

    def tearDown(self):
        self.tmp.cleanup()

    def test_parse_shapes_edges_and_pivot_parity(self):
        mermaid = "\n".join([
            "flowchart TD",
            "  %% PIVOT: Q4",
            '  subgraph Core["核心问题"]',
            '    Q0(("中心原问：选 A 还是 B？<br/>(2026)"))',
            "  end",
            '  Q1["前置：成本与 #quot;延迟#quot; 上限"] -->|"前提"| Q0',
            "  Q2(隐含前提：团队栈) -- 依赖 --> Q0",
            '  Q0 -->|"对比"| Q3{"路由分叉？"}',
            '  Q0 -.->|"延伸"| Q4(["边缘问题：迁移成本"])',
        ])
        parsed = qgraph.parse_flowchart(mermaid)
        self.assertEqual(parsed["pivot"], "Q4")
        self.assertIn("Core", parsed["subgraph_ids"])
        nmap = parsed["node_map"]
        self.assertEqual(nmap["Q0"]["shape"], "circle")
        self.assertEqual(nmap["Q0"]["question"], "中心原问：选 A 还是 B？ (2026)")
        self.assertEqual(nmap["Q1"]["question"], '前置：成本与 "延迟" 上限')
        self.assertEqual(nmap["Q2"]["shape"], "rounded")
        self.assertEqual(nmap["Q3"]["shape"], "diamond")
        self.assertEqual(nmap["Q4"]["shape"], "stadium")
        dashed_edges = [e for e in parsed["edges"] if e["dashed"]]
        self.assertEqual(len(dashed_edges), 1)
        self.assertEqual((dashed_edges[0]["from"], dashed_edges[0]["to"], dashed_edges[0]["label"]), ("Q0", "Q4", "延伸"))

        roles = qgraph.infer_node_roles(parsed)
        self.assertEqual(roles["Q0"], "center")
        self.assertEqual(roles["Q1"], "up")
        self.assertEqual(roles["Q2"], "up")
        self.assertEqual(roles["Q3"], "down")
        self.assertEqual(roles["Q4"], "fringe")

    def test_sync_preserves_hydrated_answers_resets_only_edited_and_marks_removed(self):
        code, s1 = _run_qgraph(["sync", "--store", self.store, "--mermaid", SAMPLE_GRAPH])
        self.assertEqual(code, 0)
        self.assertEqual(s1["nodes_total"], 6)
        self.assertEqual(s1["pivot_node"], "Q5")
        self.assertEqual(len(s1["unhydrated_ids"]), 6)

        # Hydrate Q1 and Q3
        code, _ = _run_qgraph([
            "record", "--store", self.store, "--id", "Q1",
            "--gist", "128K 上下文解码阶段受 HBM 带宽限制，KV Cache 读放大占 70% 以上耗时。",
            "--status", "verified", "--evidence", "E01", "E02",
        ])
        self.assertEqual(code, 0)
        code, _ = _run_qgraph([
            "record", "--store", self.store, "--id", "Q3",
            "--gist", "SGLang RadixAttention 自动跨请求复用前缀树，vLLM 依赖块级前缀缓存。",
            "--status", "verified", "--evidence", "E03",
        ])
        self.assertEqual(code, 0)

        # Write a fake evidence.jsonl to verify sync never deletes it
        ev_file = os.path.join(self.store, "evidence.jsonl")
        with open(ev_file, "w", encoding="utf-8") as f:
            f.write(json.dumps({"evidence_id": "E01", "url": "https://example.dev/1", "raw_text": "keep me"}) + "\n")

        # Edit Q3 text, remove Q2, keep Q1 unchanged, add Q6
        mutated = """flowchart TD
  Q1["128K 长上下文下显存带宽瓶颈在哪里？"] -->|"前置约束"| Q0(("高并发推理应选 vLLM 还是 SGLang？"))
  Q0 -->|"核心机制"| Q3["RadixAttention 与 vLLM APC 前缀命中率实测差多少？"]
  Q0 -->|"性能对比"| Q4["H100 实测吞吐与首字延迟如何？"]
  Q0 -.->|"边缘风险"| Q5["分布式多机缓存一致性怎么保障？"]
  Q4 -->|"排雷"| Q6["长尾请求下 OOM 触发阈值是多少？"]
"""
        code, s2 = _run_qgraph(["sync", "--store", self.store, "--mermaid", mutated])
        self.assertEqual(code, 0)
        self.assertEqual(s2["nodes_total"], 6)
        self.assertEqual(s2["removed_nodes"], 1)
        self.assertIn("Q2", s2["removed_ids"])
        self.assertIn("Q3", s2["changed_ids"])
        self.assertIn("Q6", s2["added_ids"])
        self.assertNotIn("Q1", s2["unhydrated_ids"])
        self.assertIn("Q3", s2["unhydrated_ids"])
        self.assertIn("Q6", s2["unhydrated_ids"])

        # Verify Q1 preserved, Q3 reset to draft, Q2 marked removed=True, evidence.jsonl untouched
        rows = {r["id"]: r for r in qgraph.read_jsonl(os.path.join(self.store, "nodes.jsonl"))}
        self.assertEqual(rows["Q1"]["status"], "verified")
        self.assertEqual(rows["Q1"]["evidence_ids"], ["E01", "E02"])
        self.assertEqual(rows["Q3"]["status"], "draft")
        self.assertEqual(rows["Q3"]["answer_gist"], "")
        self.assertTrue(rows["Q2"]["removed"])
        self.assertEqual(len(qgraph.read_jsonl(ev_file)), 1)

    def test_end_to_end_plan_quick_record_discover_index_pivot_merge_and_check_report(self):
        # 1. Initial sync
        code, synced = _run_qgraph(["sync", "--store", self.store, "--mermaid", SAMPLE_GRAPH])
        self.assertEqual(code, 0)
        self.assertEqual(synced["pivot_node"], "Q5")

        # 2. Plan: upstream Q1/Q2 must come before center Q0, which precedes Q3/Q4/Q5
        code, plan = _run_qgraph(["plan", "--store", self.store])
        self.assertEqual(code, 0)
        order = [t["id"] for t in plan["targets"]]
        self.assertLess(order.index("Q1"), order.index("Q0"))
        self.assertLess(order.index("Q2"), order.index("Q0"))
        self.assertLess(order.index("Q0"), order.index("Q3"))
        self.assertLess(order.index("Q0"), order.index("Q4"))
        self.assertLess(order.index("Q0"), order.index("Q5"))

        # 3. Mock ops/quick.py --save-store for Q1 and Q4
        fake_channels = {
            "parallel": lambda intent, timeout: [
                {
                    "kind": "web",
                    "url": "https://bench.example.dev/vllm-sglang",
                    "title": "H100 Inference Benchmark",
                    "source": "parallel",
                    "snippet": (
                        "Baseline setup on 8xH100. At 128K context, HBM bandwidth saturates during decode. "
                        "SGLang RadixAttention reaches 2.4x higher throughput on shared multi-turn system prompts than vLLM."
                    ),
                }
            ],
            "exa": lambda intent, timeout: [],
            "github": lambda intent, timeout: [],
            "hn": lambda intent, timeout: [],
        }
        with mock.patch.dict(quick.CHANNEL_RUNNERS, fake_channels), mock.patch.object(quick, "verify_github_repo"):
            qcode, qres = _run_quick([
                "--objective", "H100 实测吞吐与首字延迟如何？",
                "--queries", "vllm sglang h100 throughput benchmark",
                "--sources", "web",
                "--save-store", self.store,
                "--question-id", "Q4",
            ])
        self.assertEqual(qcode, 0)
        self.assertEqual(qres["store_count"], 1)
        ev_id = qres["items"][0]["evidence_id"]
        self.assertEqual(ev_id, "E01")

        # 4. Record verified gists + discover a new fringe question from Q4
        for qid, gist, evs, discover in [
            ("Q1", "128K 长上下文解码受 HBM 带宽约束，KV 读放大主导延迟。", [ev_id], None),
            ("Q2", "多轮 Agent 对话系统提示词共享率常超 75%，前缀复用收益显著。", [ev_id], None),
            ("Q0", "高前缀复用场景优先 SGLang，生态兼容性与多 LoRA 优先 vLLM。", [ev_id], None),
            ("Q3", "SGLang 用 Radix Tree 自动复用 KV，vLLM 使用块级 PagedAttention。", [ev_id], None),
            ("Q4", "8xH100 共享多轮前缀基准下 SGLang 吞吐达 vLLM 的 2.4 倍。", [ev_id], "多 LoRA 动态加载下两者吞吐谁更稳？"),
        ]:
            argv = [
                "record", "--store", self.store, "--id", qid,
                "--gist", gist, "--status", "verified", "--evidence", *evs,
            ]
            if discover:
                argv.extend(["--discover", discover, "--discover-edge", "检索新发现"])
            rc, rres = _run_qgraph(argv)
            self.assertEqual(rc, 0)
            if discover:
                self.assertEqual(len(rres["discovered_nodes"]), 1)
                self.assertEqual(rres["discovered_nodes"][0]["id"], "Q6")

        # Confirm Q6 was appended to graph.mmd as dashed fringe edge
        with open(os.path.join(self.store, "graph.mmd"), encoding="utf-8") as f:
            g_after_discover = f.read()
        self.assertIn('Q6["多 LoRA 动态加载下两者吞吐谁更稳？"]', g_after_discover)
        self.assertIn('Q4 -.->|"检索新发现"| Q6', g_after_discover)

        # 5. Long-term Agent retrieval index + zero-network quick.py read
        code, idx = _run_qgraph(["index", "--store", self.store, "--max-chars", "2200"])
        self.assertEqual(code, 0)
        self.assertLessEqual(idx["chars"], 2200)
        self.assertEqual(idx["evidence_count"], 1)
        self.assertIn("Q4 -.->|\"检索新发现\"| Q6", idx["index_markdown"])
        self.assertIn("[Q4 | verified]", idx["index_markdown"])
        self.assertIn("(evidence: E01)", idx["index_markdown"])

        rcode, rdata = _run_quick([
            "read", "--store", self.store, "--question-id", "Q4",
            "--goal", "SGLang RadixAttention throughput H100",
        ])
        self.assertEqual(rcode, 0)
        self.assertEqual(rdata["matched"], 1)
        self.assertIn("2.4x higher throughput", rdata["items"][0]["snippet"])

        # 6. Pivot auto-detects %% PIVOT: Q5 with O(1) 1-hop seed (no raw evidence dump)
        code, piv = _run_qgraph(["pivot", "--store", self.store, "--max-chars", "2400"])
        self.assertEqual(code, 0)
        self.assertEqual(piv["focal_node"]["id"], "Q5")
        self.assertEqual(piv["view_path"], os.path.join("views", "Q5.md"))
        self.assertLessEqual(piv["chars"], 2400)
        self.assertEqual(len(piv["bridge_edges"]), 1)
        self.assertEqual(piv["bridge_edges"][0]["from"], "Q0")
        self.assertEqual(piv["bridge_edges"][0]["direction"], "in")
        answered_ids = {a["id"] for a in piv["answered_questions"]}
        self.assertTrue({"Q0", "Q1", "Q2", "Q3", "Q4"}.issubset(answered_ids))
        self.assertNotIn("Baseline setup on 8xH100", piv["seed_markdown"])

        # 7. Merge Pivot subgraph back into master graph (clears %% PIVOT: Q5 and preserves all prior nodes)
        pivot_sub = """flowchart TD
  Q5(("分布式多机缓存一致性怎么保障？"))
  Q7["跨节点 KV 传输采用 RDMA 还是对象存储？"] -->|"传输前置"| Q5
  Q5 -->|"落地排雷"| Q8["多机前缀路由倾斜时如何降级？"]
"""
        code, merged = _run_qgraph(["sync", "--store", self.store, "--mermaid", pivot_sub, "--merge"])
        self.assertEqual(code, 0)
        self.assertTrue(merged["merged"])
        self.assertEqual(merged["cleared_pivot"], "Q5")
        self.assertIsNone(merged["pivot_node"])
        self.assertIn("Q7", merged["added_node_ids"])
        self.assertIn("Q8", merged["added_node_ids"])
        self.assertEqual(merged["nodes_total"], 9)
        # Hydrated answers from master must still be intact
        self.assertNotIn("Q4", merged["unhydrated_ids"])
        self.assertIn("Q7", merged["unhydrated_ids"])
        self.assertIn("Q8", merged["unhydrated_ids"])

        # 8. check-report: rejects leaked Q#/E# & rigid WWHR table, ignores top mermaid fence & link URLs
        bad_report = os.path.join(self.store, "bad_report.md")
        with open(bad_report, "w", encoding="utf-8") as f:
            f.write("\n".join([
                "# 推理引擎选型",
                "",
                "```mermaid",
                "flowchart TD",
                '  Q1["ok inside fence"] --> Q0(("ok"))',
                "```",
                "",
                "针对 Q0 的分析显示，吞吐翻倍 [E01]。",
                "",
                "| 方案 | What | Why | How | Result |",
                "|---|---|---|---|---|",
                "| SGLang | 引擎 | 快 | Radix | 2.4x |",
                "",
            ]))
        code, chk_bad = _run_qgraph(["check-report", "--store", self.store, "--report", bad_report])
        self.assertEqual(code, 1)
        self.assertFalse(chk_bad["ok"])
        self.assertGreaterEqual(chk_bad["stats"]["leaked_q_ids"], 1)
        self.assertGreaterEqual(chk_bad["stats"]["leaked_e_ids"], 1)
        self.assertEqual(chk_bad["stats"]["wwhr_tables"], 1)

        good_report = os.path.join(self.store, "report.md")
        with open(good_report, "w", encoding="utf-8") as f:
            f.write("\n".join([
                "# 高并发长上下文推理引擎选型",
                "",
                "```mermaid",
                "flowchart TD",
                '  Q1["128K 长上下文下显存带宽瓶颈在哪里？"] --> Q0(("高并发推理应选 vLLM 还是 SGLang？"))',
                "```",
                "",
                "在 128K 长上下文解码阶段，HBM 显存带宽与 KV Cache 读放大成为主要延迟瓶颈；"
                "多轮 Agent 对话中系统提示词共享率常超 75%，使前缀复用成为选型分水岭。",
                "",
                "## 核心机制与实测对比",
                "",
                "| 引擎 | 前缀缓存机制 | 8xH100 共享多轮吞吐 | 生态与多 LoRA 兼容 |",
                "|---|---|---|---|",
                "| SGLang | Radix Tree 自动前缀树复用 | 达 vLLM 的 2.4 倍（[基准评测](https://bench.example.dev/vllm-sglang)） | 需关注多 LoRA 动态加载稳定性 |",
                "| vLLM | 块级 PagedAttention 前缀缓存 | 通用无复用场景表现稳健 | 社区生态与多 LoRA 支持最成熟 |",
                "",
                "## 延伸专题",
                "",
                "- 分布式多机缓存一致性已另起专题分析，详见 [分布式缓存一致性专题](views/Q5.md)。",
                "",
            ]))
        code, chk_good = _run_qgraph(["check-report", "--store", self.store, "--report", good_report])
        self.assertEqual(code, 0, f"Unexpected errors: {chk_good}")
        self.assertTrue(chk_good["ok"])
        self.assertEqual(chk_good["errors"], [])
        self.assertEqual(chk_good["warnings"], [])

    def test_merge_pivot_alias_collision_remap_cycles_and_skipped_node_warnings(self):
        cyclic = """flowchart TD
  Q1["前置约束：冷启动成本？"] -->|"前提"| Q0(("边缘部署选哪套方案？"))
  Q0 -->|"反馈"| Q2["离线容灾如何回滚？"]
  Q2 -.->|"回流"| Q1
"""
        code, s = _run_qgraph(["sync", "--store", self.store, "--mermaid", cyclic])
        self.assertEqual(code, 0)
        self.assertEqual(s["nodes_total"], 3)

        code, plan = _run_qgraph(["plan", "--store", self.store])
        self.assertEqual(code, 0)
        self.assertEqual(set(plan["topo_order"]), {"Q0", "Q1", "Q2"})

        # Hydrate Q1 and Q2
        _run_qgraph([
            "record", "--store", self.store, "--id", "Q1",
            "--gist", "边缘节点冷启动主要受容器镜像拉取体积影响。", "--status", "verified", "--evidence", "E01",
        ])
        _run_qgraph([
            "record", "--store", self.store, "--id", "Q2",
            "--gist", "基于不可变根文件系统快照可在 5 秒内完成离线回滚。", "--status", "verified", "--evidence", "E02",
        ])

        # merge-pivot with colliding non-focal ID Q1 (different label) -> safely remaps instead of overwriting master Q1
        sub = """flowchart TD
  Q2(("离线容灾如何回滚？"))
  Q1["全新子问题：断点续传校验如何做？"] -->|"延伸"| Q2
"""
        code, mp = _run_qgraph(["merge-pivot", "--store", self.store, "--mermaid", sub])
        self.assertEqual(code, 0)
        self.assertEqual(mp["remapped_ids"].get("Q1"), "Q3")
        self.assertEqual(mp["nodes_total"], 4)
        rows = {r["id"]: r for r in qgraph.read_jsonl(os.path.join(self.store, "nodes.jsonl"))}
        self.assertEqual(rows["Q1"]["status"], "verified")
        self.assertEqual(rows["Q3"]["question"], "全新子问题：断点续传校验如何做？")

        # check-report warns when verified node Q2 is skipped and explicit WWHR bullets appear
        sparse_report = os.path.join(self.store, "sparse.md")
        with open(sparse_report, "w", encoding="utf-8") as f:
            f.write("\n".join([
                "# 边缘部署简报",
                "",
                "- **What**: 边缘容器镜像精简方案",
                "- **Why**: 降低边缘节点冷启动镜像拉取体积",
                "- **How**: 采用分层按需拉取镜像",
                "- **Result**: 冷启动耗时显著缩短",
                "",
            ]))
        code, chk = _run_qgraph(["check-report", "--store", self.store, "--report", sparse_report])
        self.assertEqual(code, 0)
        self.assertTrue(any("bullet template" in w for w in chk["warnings"]))
        self.assertTrue(any("verified node Q2" in w for w in chk["warnings"]))

    def test_vaults_focus_depth_pivot_history_and_reuse_check(self):
        vault_root = os.path.join(self.tmp.name, "permanent-vaults")
        v1 = os.path.join(vault_root, "llm-serving")
        v2 = os.path.join(vault_root, "agent-memory")

        # 1. Build a multi-hop graph in v1 (7 nodes across 3 hops from Q1)
        deep_graph = """flowchart TD
  %% PIVOT: Q5
  Q1["128K 长上下文下 HBM 显存带宽瓶颈？"] -->|"前置约束"| Q0(("推理引擎选 vLLM 还是 SGLang？"))
  Q2["多轮对话前缀复用率有多高？"] -->|"业务前提"| Q0
  Q0 -->|"核心机制"| Q3["RadixAttention 与 PagedAttention 差异？"]
  Q0 -.->|"边缘探索"| Q5["分布式多机 KV 缓存一致性如何保障？"]
  Q3 -->|"落地排雷"| Q4["长尾请求下 OOM 触发阈值是多少？"]
  Q4 -->|"后续监控"| Q6["Prometheus 显存碎片指标如何告警？"]
"""
        code, _ = _run_qgraph(["sync", "--store", v1, "--mermaid", deep_graph])
        self.assertEqual(code, 0)
        _run_qgraph([
            "record", "--store", v1, "--id", "Q1",
            "--gist", "128K 长上下文解码阶段受 HBM 显存带宽约束，KV 读放大占 70% 耗时。",
            "--status", "verified", "--evidence", "E01",
        ])
        _run_qgraph([
            "record", "--store", v1, "--id", "Q3",
            "--gist", "SGLang RadixAttention 自动跨请求复用前缀树，vLLM 采用块级 PagedAttention。",
            "--status", "verified", "--evidence", "E02",
        ])
        with open(os.path.join(v1, "report.md"), "w", encoding="utf-8") as f:
            f.write("# 高并发推理引擎深度选型\n\n摘要内容。\n")
        with open(os.path.join(v1, "evidence.jsonl"), "w", encoding="utf-8") as f:
            f.write(json.dumps({
                "evidence_id": "E01",
                "key": "url:https://bench.example.dev/hbm-kv",
                "canonical_url": "https://bench.example.dev/hbm-kv",
                "title": "HBM Bandwidth and KV Cache Prefix Sharing Study",
                "sources": ["parallel"],
                "raw_text": "At 128K context, HBM bandwidth limits decode throughput; RadixAttention prefix tree sharing improves KV cache hit rate by 85%.",
                "last_seen": "2026-12-10T07:00:00-08:00",
            }, ensure_ascii=False) + "\n")
            f.write(json.dumps({
                "evidence_id": "E02",
                "key": "url:https://bench.example.dev/reused-doc",
                "canonical_url": "https://bench.example.dev/reused-doc",
                "title": "Prior Reused Benchmark",
                "sources": ["exa"],
                "reused_from_vault": "earlier-study",
                "reused_from_evidence_id": "E09",
                "raw_text": "Reused benchmark note.",
                "last_seen": "2026-12-10T07:05:00-08:00",
            }, ensure_ascii=False) + "\n")

        # 2. Pivot merge records pivot_history in meta.json (multi-pivot lineage)
        sub1 = """flowchart TD
  Q5(("分布式多机 KV 缓存一致性如何保障？"))
  Q7["跨机 RDMA KV 同步开销有多大？"] -->|"传输成本"| Q5
"""
        code, mp1 = _run_qgraph(["merge-pivot", "--store", v1, "--mermaid", sub1])
        self.assertEqual(code, 0)
        self.assertEqual(mp1["pivot_history_count"], 1)
        with open(os.path.join(v1, "meta.json"), encoding="utf-8") as f:
            meta1 = json.load(f)
        self.assertEqual(len(meta1["pivot_history"]), 1)
        self.assertEqual(meta1["pivot_history"][0]["pivot_node"], "Q5")
        self.assertEqual(meta1["pivot_history"][0]["added_nodes"], ["Q7"])
        self.assertEqual(meta1["pivot_history"][0]["view_path"], os.path.join("views", "Q5.md"))

        sub2 = """flowchart TD
  Q7(("跨机 RDMA KV 同步开销有多大？"))
  Q7 -.->|"容灾降级"| Q8["网络抖动时如何回退到本地重算？"]
"""
        code, mp2 = _run_qgraph(["sync", "--store", v1, "--mermaid", sub2, "--merge"])
        self.assertEqual(code, 0)
        self.assertEqual(mp2["pivot_history_count"], 2)
        with open(os.path.join(v1, "meta.json"), encoding="utf-8") as f:
            meta2 = json.load(f)
        self.assertEqual(len(meta2["pivot_history"]), 2)
        self.assertEqual(meta2["pivot_history"][1]["pivot_node"], "Q7")
        self.assertEqual(meta2["pivot_history"][1]["added_nodes"], ["Q8"])

        # 3. Focus scaling: depth 1 vs depth 2 on Q0 (and verify shapes, labels, edges, and %% PIVOT preservation)
        # Re-add %% PIVOT: Q5 to test pivot preservation inside focused subgraph
        g_path = os.path.join(v1, "graph.mmd")
        with open(g_path, encoding="utf-8") as f:
            g_text = f.read()
        with open(g_path, "w", encoding="utf-8") as f:
            f.write(g_text.replace("flowchart TD\n", "flowchart TD\n  %% PIVOT: Q5\n", 1))

        code, f1 = _run_qgraph(["focus", "--store", v1, "--node", "Q0", "--depth", "1"])
        self.assertEqual(code, 0)
        self.assertEqual(f1["depth"], 1)
        self.assertEqual(set(f1["focused_node_ids"]), {"Q0", "Q1", "Q2", "Q3", "Q5"})
        self.assertEqual(f1["total_nodes"], 9)
        self.assertEqual(f1["hidden_nodes_count"], 4)
        self.assertEqual(f1["pivot_node"], "Q5")
        self.assertTrue(f1["mermaid"].startswith("flowchart TD\n"))
        self.assertIn("%% PIVOT: Q5", f1["mermaid"])
        self.assertIn('Q0(("推理引擎选 vLLM 还是 SGLang？"))', f1["mermaid"])
        self.assertIn('Q0 -.->|"边缘探索"| Q5', f1["mermaid"])
        self.assertNotIn("Q6", f1["mermaid"])

        code, f2 = _run_qgraph(["focus", "--store", v1, "--node", "Q0", "--depth", "2"])
        self.assertEqual(code, 0)
        self.assertEqual(f2["depth"], 2)
        self.assertEqual(set(f2["focused_node_ids"]), {"Q0", "Q1", "Q2", "Q3", "Q4", "Q5", "Q7"})
        self.assertEqual(f2["hidden_nodes_count"], 2)
        self.assertNotIn("Q6", f2["focused_node_ids"])
        self.assertNotIn("Q8", f2["focused_node_ids"])

        # 4. Create second vault v2 with overlapping KV cache / RadixAttention question for reuse-check + vaults listing
        v2_graph = """flowchart TD
  Q1["128K 长上下文下 HBM 显存带宽与 KV Cache 瓶颈怎么缓解？"] --> Q0(("多轮 Agent 记忆与前缀缓存如何结合？"))
  Q0 -.->|"边缘"| Q2["RadixAttention 前缀树共享率如何提升？"]
"""
        code, _ = _run_qgraph(["sync", "--store", v2, "--mermaid", v2_graph])
        self.assertEqual(code, 0)

        # 5. Vaults listing (via --vault-root and via MOYU_VAULT_ROOT env)
        code, vlist = _run_qgraph(["vaults", "--vault-root", vault_root])
        self.assertEqual(code, 0)
        self.assertEqual(vlist["count"], 2)
        by_slug = {v["slug"]: v for v in vlist["vaults"]}
        self.assertEqual(by_slug["llm-serving"]["title"], "高并发推理引擎深度选型")
        self.assertEqual(by_slug["llm-serving"]["nodes_count"], 9)
        self.assertEqual(by_slug["llm-serving"]["verified_count"], 2)
        self.assertEqual(by_slug["llm-serving"]["evidence_count"], 2)
        self.assertEqual(by_slug["llm-serving"]["reused_count"], 1)
        self.assertEqual(by_slug["llm-serving"]["pivot_count"], 2)
        self.assertEqual(by_slug["llm-serving"]["path"], os.path.abspath(v1))
        self.assertEqual(by_slug["agent-memory"]["title"], "多轮 Agent 记忆与前缀缓存如何结合？")
        self.assertEqual(by_slug["agent-memory"]["fringe_count"], 1)

        with mock.patch.dict(os.environ, {"MOYU_VAULT_ROOT": vault_root}):
            code_env, vlist_env = _run_qgraph(["vaults"])
        self.assertEqual(code_env, 0)
        self.assertEqual(vlist_env["count"], 2)

        # 6. Zero-network reuse-check from v2 against vault_root (excludes v2 itself!)
        with mock.patch.object(core, "http", side_effect=AssertionError("reuse-check must be zero-network")):
            code_rc, rc_out = _run_qgraph(["reuse-check", "--store", v2, "--vault-root", vault_root, "--question-id", "Q1"])
        self.assertEqual(code_rc, 0)
        self.assertEqual(rc_out["scanned_vaults"], ["llm-serving"])
        self.assertEqual(rc_out["checked_questions"], ["Q1"])
        self.assertGreaterEqual(rc_out["summary"]["reusable_questions_count"], 1)
        self.assertGreaterEqual(rc_out["summary"]["reusable_evidence_count"], 1)
        self.assertEqual(rc_out["reusable_questions"][0]["source_vault"], "llm-serving")
        self.assertEqual(rc_out["reusable_evidence"][0]["source_vault"], "llm-serving")
        self.assertEqual(rc_out["reusable_evidence"][0]["source_evidence_id"], "E01")

    def test_next_guidance_across_qgraph_subcommands(self):
        code, sync_out = _run_qgraph(["sync", "--store", self.store, "--mermaid", SAMPLE_GRAPH])
        self.assertEqual(code, 0)
        self.assertIn("moyu qgraph plan", sync_out["next"])

        code, plan_out = _run_qgraph(["plan", "--store", self.store])
        self.assertEqual(code, 0)
        self.assertIn("moyu search --objective", plan_out["next"])
        self.assertIn("--save-store", plan_out["next"])
        self.assertIn("--question-id", plan_out["next"])

        code, rec_out = _run_qgraph([
            "record", "--store", self.store, "--id", "Q1",
            "--gist", "HBM 带宽限制 decode 阶段吞吐。",
            "--status", "verified", "--evidence", "E01",
        ])
        self.assertEqual(code, 0)
        self.assertIn("moyu qgraph plan", rec_out["next"])

        code, idx_out = _run_qgraph(["index", "--store", self.store])
        self.assertEqual(code, 0)
        self.assertIn("moyu search read", idx_out["next"])

        code, piv_out = _run_qgraph(["pivot", "--store", self.store])
        self.assertEqual(code, 0)
        self.assertIn("moyu qgraph merge-pivot", piv_out["next"])

        code, vl_out = _run_qgraph(["vaults", "--vault-root", self.tmp.name])
        self.assertEqual(code, 0)
        self.assertIn("moyu recall", vl_out["next"])

        code, rc_out = _run_qgraph(["reuse-check", "--store", self.store, "--vault-root", self.tmp.name])
        self.assertEqual(code, 0)
        self.assertIn("moyu qgraph plan", rc_out["next"])

        rep_path = os.path.join(self.store, "report.md")
        with open(rep_path, "w", encoding="utf-8") as f:
            f.write("# 推理选型结论\n\nHBM 带宽限制了 128K 长上下文下的 decode 吞吐。\n")
        code, cr_out = _run_qgraph(["check-report", "--store", self.store, "--report", rep_path])
        self.assertEqual(code, 0)
        self.assertIn("moyu brief render", cr_out["next"])

    def test_bilingual_reuse_check_stopword_dampening_and_linked_evidence(self):
        vault_root = os.path.join(self.tmp.name, "bilingual-vaults")
        v_mem = os.path.join(vault_root, "agent-memory-vault")
        v_rl = os.path.join(vault_root, "rl-training-vault")
        v_new = os.path.join(vault_root, "new-compression-vault")

        # Sibling 1: verified Chinese node linked to an English paper about memory/retrieval/compression
        _run_qgraph(["sync", "--store", v_mem, "--mermaid", 'flowchart TD\n  Q0(("长程记忆与上下文压缩"))\n'])
        _run_qgraph([
            "record", "--store", v_mem, "--id", "Q0",
            "--gist", "分层检索与上下文压缩显著降低记忆遗忘率。",
            "--status", "verified", "--evidence", "E01",
        ])
        with open(os.path.join(v_mem, "evidence.jsonl"), "w", encoding="utf-8") as f:
            f.write(json.dumps({
                "evidence_id": "E01",
                "canonical_url": "https://arxiv.org/abs/2605.99999",
                "title": "Hierarchical Memory Retrieval and Context Compaction",
                "raw_text": "Structured memory retrieval with context compaction reduces forgetting across long trajectories.",
            }) + "\n")

        # Sibling 2: RL vault sharing only generic domain words ("agent", "llm", "系统", "模型", "优化")
        _run_qgraph(["sync", "--store", v_rl, "--mermaid", 'flowchart TD\n  Q0(("LLM Agent 系统模型优化方法"))\n'])
        _run_qgraph([
            "record", "--store", v_rl, "--id", "Q0",
            "--gist", "长程 LLM Agent 系统的通用模型奖励优化架构方法。",
            "--status", "verified", "--evidence", "E01",
        ])
        with open(os.path.join(v_rl, "evidence.jsonl"), "w", encoding="utf-8") as f:
            f.write(json.dumps({
                "evidence_id": "E01",
                "canonical_url": "https://arxiv.org/abs/2605.11111",
                "title": "LLM Agent System Optimization Framework",
                "raw_text": "Reinforcement learning credit assignment for LLM agent policy optimization.",
            }) + "\n")

        # Target vault asks in Chinese about memory retrieval & context compression
        _run_qgraph([
            "sync", "--store", v_new, "--mermaid",
            'flowchart TD\n  Q1["长程 Agent 系统如何通过检索与上下文压缩避免记忆遗忘？"] --> Q0(("上下文压缩方案"))\n  Q2["LLM Agent 系统通用优化方法是什么？"] --> Q0\n',
        ])
        code, rc = _run_qgraph(["reuse-check", "--store", v_new, "--vault-root", vault_root, "--question-id", "Q1"])
        self.assertEqual(code, 0)
        # Must match memory vault AND follow linked E01 English paper
        ev_urls = {e["canonical_url"] for e in rc["reusable_evidence"]}
        self.assertIn("https://arxiv.org/abs/2605.99999", ev_urls)
        # Must NOT false-positive match RL vault that shares only dampened generic words
        matched_vaults_ev = {e["source_vault"] for e in rc["reusable_evidence"]}
        self.assertIn("agent-memory-vault", matched_vaults_ev)
        self.assertNotIn("rl-training-vault", matched_vaults_ev)
        linked = [e for e in rc["reusable_evidence"] if e["canonical_url"] == "https://arxiv.org/abs/2605.99999"]
        self.assertTrue(any(e.get("linked_via_question_id") == "Q0" for e in linked))

        # Generic-only query Q2 should NOT match unrelated RL vault at high score
        code2, rc2 = _run_qgraph(["reuse-check", "--store", v_new, "--vault-root", vault_root, "--question-id", "Q2"])
        self.assertEqual(code2, 0)
        self.assertEqual(rc2["summary"]["reusable_questions_count"], 0)
        self.assertEqual(rc2["summary"]["reusable_evidence_count"], 0)

    def test_plan_rediscover_waves_and_prompt_engine(self):
        graph = """flowchart TD
  Q1["前置1：瓶颈在哪？"] --> Q0(("中心：选型方案是什么？"))
  Q2["前置2：约束是什么？"] --> Q0
  Q0 --> Q3["下游1：机制对比？"]
  Q3 --> Q4["下游2：失效边界？"]
  Q0 -.-> Q5["边缘：未来演进？"]
"""
        code, _ = _run_qgraph(["sync", "--store", self.store, "--mermaid", graph])
        self.assertEqual(code, 0)

        code, plan = _run_qgraph(["plan", "--store", self.store])
        self.assertEqual(code, 0)
        self.assertIn("waves", plan)
        self.assertIn("rediscover_waves", plan)
        # Standard waves: Q1/Q2 before Q0, Q0 before Q3/Q5, Q3 before Q4
        flat_std = [nid for w in plan["waves"] for nid in w]
        self.assertLess(flat_std.index("Q1"), flat_std.index("Q0"))
        self.assertLess(flat_std.index("Q0"), flat_std.index("Q3"))
        # Rediscover waves: leaves first (Q3 before Q4), center Q0 strictly LAST
        rw = plan["rediscover_waves"]
        self.assertEqual(rw[-1], ["Q0"])
        flat_rw = [nid for w in rw for nid in w]
        self.assertLess(flat_rw.index("Q3"), flat_rw.index("Q4"))
        self.assertLess(flat_rw.index("Q4"), flat_rw.index("Q0"))

        # Leaf rediscover prompt (default allow_sim=False)
        code, p_leaf = _run_qgraph([
            "prompt", "--store", self.store, "--node", "Q1",
            "--mode", "rediscover", "--budget-min", "40",
        ])
        self.assertEqual(code, 0)
        self.assertEqual(p_leaf["node"]["role"], "up")
        self.assertEqual(p_leaf["node"]["timebox"]["retrieval_min"], 10)
        self.assertEqual(p_leaf["node"]["timebox"]["analysis_min"], 22)
        self.assertEqual(p_leaf["node"]["timebox"]["write_freeze_min"], 8)
        leaf_txt = p_leaf["prompt"]
        for needle in (
            "第一性原理",
            "理论局限",
            "工程问题",
            "实验缺陷",
            "相信问题可解，怀疑每一种解法",
            "moyu recall",
            "moyu search",
            "read_cache/*.json",
            "禁止再递归派生 4–6 个子代理",
            "禁止编写玩具 Python 仿真脚本",
            "moyu qgraph record",
        ):
            self.assertIn(needle, leaf_txt)

        # Center rediscover prompt with --allow-sim
        code, p_center = _run_qgraph([
            "prompt", "--store", self.store, "--node", "Q0",
            "--mode", "rediscover", "--allow-sim", "--budget-min", "30",
        ])
        self.assertEqual(code, 0)
        self.assertEqual(p_center["node"]["role"], "center")
        c_txt = p_center["prompt"]
        for needle in (
            "研究重发现任务",
            "一作",
            "moyu qgraph index",
            "moyu search read",
            "[Synthetic Simulation]",
            "moyu qgraph check-report",
            "--mode rediscover",
        ):
            self.assertIn(needle, c_txt)

        # --all in --mode fast emits all active nodes ordered by rediscover_waves
        code, p_all = _run_qgraph(["prompt", "--store", self.store, "--all", "--mode", "fast"])
        self.assertEqual(code, 0)
        self.assertEqual(p_all["count"], 6)
        self.assertEqual(p_all["prompts"][-1]["id"], "Q0")

    def test_upgraded_check_report_grounding_numerics_sim_and_rediscovery_triage(self):
        _run_qgraph(["sync", "--store", self.store, "--mermaid", 'flowchart TD\n  Q0(("推理框架评估"))\n'])
        with open(os.path.join(self.store, "evidence.jsonl"), "w", encoding="utf-8") as f:
            f.write(json.dumps({
                "evidence_id": "E01",
                "canonical_url": "https://grounded.example.dev/paper",
                "url": "https://grounded.example.dev/paper",
                "title": "Grounded Paper",
                "raw_text": "Grounded benchmark.",
            }) + "\n")

        rep = os.path.join(self.store, "report.md")
        with open(rep, "w", encoding="utf-8") as f:
            f.write("\n".join([
                "# 推理框架评估",
                "",
                "## 实测对比",
                "",
                "该方案将吞吐提升了 45%，但未附来源链接。",
                "",
                "某合成仿真脚本测得延迟下降 30%，未做标签隔离。",
                "",
                "引用了一个不存在于证据库的链接：https://hallucinated.example.dev/fake。",
                "",
                "另一个已知链接：[真实论文](https://grounded.example.dev/paper) 测得 12ms 延迟。",
                "",
                "这里只讨论了理论局限，遗漏了另外两个分类。",
                "",
            ]))

        # Default mode: ungrounded URL is warning (ok=True, exit 0)
        code_w, chk_w = _run_qgraph(["check-report", "--store", self.store, "--report", rep, "--mode", "rediscover"])
        self.assertEqual(code_w, 0)
        self.assertTrue(chk_w["ok"])
        self.assertEqual(chk_w["stats"]["ungrounded_urls"], 1)
        self.assertGreaterEqual(chk_w["stats"]["uncited_numeric_units"], 1)
        self.assertEqual(chk_w["stats"]["unisolated_simulation_units"], 1)
        self.assertEqual(chk_w["rediscovery_triage"]["theoretical_limits"], True)
        self.assertEqual(chk_w["rediscovery_triage"]["engineering_issues"], False)
        self.assertEqual(chk_w["rediscovery_triage"]["experimental_flaws"], False)
        self.assertEqual(chk_w["rediscovery_triage"]["covered"], 1)

        # --strict-grounding: ungrounded URL becomes hard error (ok=False, exit 1)
        code_s, chk_s = _run_qgraph(["check-report", "--store", self.store, "--report", rep, "--strict-grounding", "--mode", "rediscover"])
        self.assertEqual(code_s, 1)
        self.assertFalse(chk_s["ok"])
        self.assertTrue(any("hallucinated.example.dev" in e for e in chk_s["errors"]))

        # Clean isolated report with full 3-way triage passes with 0 errors and 0 warnings
        clean_rep = os.path.join(self.store, "clean.md")
        with open(clean_rep, "w", encoding="utf-8") as f:
            f.write("\n".join([
                "# 推理框架评估",
                "",
                "## 综合结论",
                "",
                "基于 [真实论文](https://grounded.example.dev/paper)，吞吐提升 45%。",
                "合成仿真结果 [Synthetic Simulation] 显示理论极限下延迟约 12ms。",
                "该结论分别归因于理论局限、工程问题与实验缺陷三个维度。",
                "",
            ]))
        code_c, chk_c = _run_qgraph(["check-report", "--store", self.store, "--report", clean_rep, "--strict-grounding", "--mode", "rediscover"])
        self.assertEqual(code_c, 0, f"Unexpected errors: {chk_c}")
        self.assertEqual(chk_c["errors"], [])
        self.assertEqual(chk_c["warnings"], [])
        self.assertEqual(chk_c["rediscovery_triage"]["covered"], 3)

    def test_four_layer_reports_prompt_record_source_refs_and_recompile(self):
        code, _ = _run_qgraph(["sync", "--store", self.store, "--mermaid", SAMPLE_GRAPH])
        self.assertEqual(code, 0)

        # Seed evidence with canon_id
        with open(os.path.join(self.store, "evidence.jsonl"), "w", encoding="utf-8") as f:
            f.write(json.dumps({
                "evidence_id": "E01",
                "canon_id": "arxiv:2606.26479",
                "canonical_url": "https://arxiv.org/abs/2606.26479",
                "url": "https://arxiv.org/abs/2606.26479",
                "title": "FlashKV Paper",
                "question_ids": ["Q1"],
                "raw_text": "HBM bandwidth saturates past 64K tokens.",
            }) + "\n")

        # 1. Leaf prompt targets reports/Q1.md with compile_meta frontmatter; center targets report.md + reports/Q0.md
        c_leaf, p_leaf = _run_qgraph(["prompt", "--store", self.store, "--node", "Q1", "--mode", "rediscover"])
        self.assertEqual(c_leaf, 0)
        self.assertIn(os.path.join("reports", "Q1.md"), p_leaf["prompt"])
        self.assertIn("compile_meta:", p_leaf["prompt"])
        self.assertIn("moyu corpus search", p_leaf["prompt"])

        c_ctr, p_ctr = _run_qgraph(["prompt", "--store", self.store, "--node", "Q0", "--mode", "rediscover"])
        self.assertEqual(c_ctr, 0)
        self.assertIn(os.path.join("reports", "*.md"), p_ctr["prompt"])
        self.assertIn(os.path.join("reports", "Q0.md"), p_ctr["prompt"])
        self.assertIn("report.md", p_ctr["prompt"])

        # 2. record auto-resolves source_refs from evidence.jsonl and stores explicit report_ref + extra source_ref
        c_rec, r_out = _run_qgraph([
            "record", "--store", self.store,
            "--id", "Q1",
            "--gist", "HBM 带宽在 64K 后饱和",
            "--status", "verified",
            "--evidence", "E01",
            "--source-ref", "gh:vllm-project/vllm",
            "--report-ref", "reports/Q1.md",
        ])
        self.assertEqual(c_rec, 0)
        self.assertEqual(r_out["node"]["source_refs"], ["gh:vllm-project/vllm", "arxiv:2606.26479"])
        self.assertEqual(r_out["node"]["report_ref"], "reports/Q1.md")

        # sync preserves source_refs and report_ref on unchanged node
        c_sync, _ = _run_qgraph(["sync", "--store", self.store, "--mermaid", SAMPLE_GRAPH])
        self.assertEqual(c_sync, 0)
        nodes_after = qgraph.read_jsonl(os.path.join(self.store, "nodes.jsonl"))
        q1_row = next(r for r in nodes_after if r["id"] == "Q1")
        self.assertEqual(q1_row["source_refs"], ["gh:vllm-project/vllm", "arxiv:2606.26479"])
        self.assertEqual(q1_row["report_ref"], "reports/Q1.md")

        # 3. pivot keeps view_path for backwards compatibility and adds report_path
        c_piv, piv = _run_qgraph(["pivot", "--store", self.store, "--node", "Q5"])
        self.assertEqual(c_piv, 0)
        self.assertEqual(piv["view_path"], os.path.join("views", "Q5.md"))
        self.assertEqual(piv["report_path"], os.path.join("reports", "Q5.md"))

        # 4. zero-network recompile prompt forbids live web search and anchors on corpus refs
        c_rc1, rc_one = _run_qgraph(["recompile", "--store", self.store, "--node", "Q1", "--mode", "rediscover"])
        self.assertEqual(c_rc1, 0)
        self.assertTrue(rc_one["zero_network"])
        self.assertIn("arxiv:2606.26479", rc_one["corpus_refs"])
        self.assertIn("严禁", rc_one["prompt"])
        self.assertIn("moyu corpus show", rc_one["prompt"])
        self.assertIn("compile_meta:", rc_one["prompt"])

        c_rc_all, rc_all = _run_qgraph(["recompile", "--store", self.store, "--all", "--mode", "fast"])
        self.assertEqual(c_rc_all, 0)
        self.assertTrue(rc_all["zero_network"])
        self.assertEqual(rc_all["count"], 6)
        self.assertEqual(rc_all["prompts"][-1]["id"], "Q0")

        # 5. check-report accepts URLs grounded in global corpus even when absent from vault evidence.jsonl,
        #    and skips sibling node coverage warnings for leaf reports/Q1.md.
        corpus_dir = os.path.join(self.tmp.name, "corpus")
        core.upsert_corpus_item(
            {
                "canon_id": "url:globalonly01",
                "url": "https://corpus-only.example.dev/paper",
                "canonical_url": "https://corpus-only.example.dev/paper",
                "kind": "paper",
                "title": "Global Corpus Paper",
            },
            vault_ref="other-vault#Q2",
            raw_text="Verified global paper measurement.",
            corpus_root_arg=corpus_dir,
        )
        os.makedirs(os.path.join(self.store, "reports"), exist_ok=True)
        leaf_rep = os.path.join(self.store, "reports", "Q1.md")
        with open(leaf_rep, "w", encoding="utf-8") as f:
            f.write("\n".join([
                "# HBM 带宽瓶颈",
                "",
                "根据 [全局论文](https://corpus-only.example.dev/paper)，吞吐提升 22%。",
                "",
            ]))
        c_chk, chk = _run_qgraph([
            "check-report", "--store", self.store,
            "--report", leaf_rep,
            "--strict-grounding",
            "--corpus-root", corpus_dir,
        ])
        self.assertEqual(c_chk, 0, f"Unexpected errors: {chk}")
        self.assertEqual(chk["errors"], [])
        self.assertEqual(chk["stats"]["ungrounded_urls"], 0)
        self.assertEqual(chk["stats"]["potentially_skipped_nodes"], 0)


if __name__ == "__main__":
    unittest.main()
