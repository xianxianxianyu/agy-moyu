#!/usr/bin/env python3
"""Unit tests for ops/quick.py Hourglass Multi-Source Quick Research operator.

All network calls are mocked; zero real HTTP requests are made.
"""
from __future__ import annotations

import io
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from contextlib import redirect_stdout
from types import SimpleNamespace
from unittest import mock

OPS_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "scripts", "ops"))
if OPS_DIR not in sys.path:
    sys.path.insert(0, OPS_DIR)

import _core as core
import quick


def _run_quick_main(argv: list[str]) -> tuple[int, dict, str]:
    buf = io.StringIO()
    with redirect_stdout(buf):
        code = quick.main(argv)
    raw = buf.getvalue()
    return code, json.loads(raw), raw


class QuickResearchUnitTests(unittest.TestCase):
    def setUp(self):
        core.WARNINGS.clear()
        core.CALLS.clear()
        # Isolate unit tests from the developer's real ~/.moyu/vault and ~/.moyu/corpus by default
        self._env_patcher = mock.patch.dict(
            os.environ,
            {"MOYU_VAULT_ROOT": "", "MOYU_CORPUS_ROOT": ""},
            clear=False,
        )
        self._env_patcher.start()
        self.addCleanup(self._env_patcher.stop)

    def test_url_canonicalization_and_dedup_key(self):
        u1 = "http://www.Example.com/blog/vllm/?utm_source=hn&b=2&fbclid=abc&a=1#section"
        u2 = "https://example.com/blog/vllm?a=1&b=2&ref=twitter"
        self.assertEqual(quick.canonicalize_url(u1), "https://example.com/blog/vllm?a=1&b=2")
        self.assertEqual(quick.canonicalize_url(u1), quick.canonicalize_url(u2))
        self.assertEqual(quick.dedup_key(u1), quick.dedup_key(u2))

        # GitHub repo URL normalization (.git, trailing slash, case, tracking)
        g1 = "http://www.github.com/VLLM-Project/vLLM.git/?utm_medium=social"
        g2 = "https://github.com/vllm-project/vllm"
        self.assertEqual(quick.canonicalize_url(g1), "https://github.com/vllm-project/vllm")
        self.assertEqual(quick.dedup_key(g1), "gh:vllm-project/vllm")
        self.assertEqual(quick.dedup_key(g1), quick.dedup_key(g2))

        # arXiv / alphaXiv / HF paper dedup key
        a1 = "https://arxiv.org/abs/2401.12345v2"
        a2 = "https://www.alphaxiv.org/abs/2401.12345"
        a3 = "https://huggingface.co/papers/2401.12345"
        self.assertEqual(quick.dedup_key(a1), "arxiv:2401.12345")
        self.assertEqual(quick.dedup_key(a1), quick.dedup_key(a2))
        self.assertEqual(quick.dedup_key(a1), quick.dedup_key(a3))

    def test_rrf_consensus_boost_and_cross_source_dedup(self):
        # Consensus URL appears at rank 2 in parallel and rank 2 in exa and rank 1 in hn -> beats rank 1 single-source
        results = {
            "parallel": [
                {
                    "kind": "web",
                    "url": "https://only-parallel.dev/post?utm_source=x",
                    "title": "Single Source Top",
                    "source": "parallel",
                    "snippet": "Only parallel mentions KV cache latency.",
                },
                {
                    "kind": "web",
                    "url": "http://www.consensus.dev/bench/?ref=p",
                    "title": "Consensus Bench",
                    "source": "parallel",
                    "snippet": "KV cache latency dropped by 42% on H100.",
                },
            ],
            "exa": [
                {
                    "kind": "web",
                    "url": "https://only-exa.dev/post",
                    "title": "Only Exa Top",
                    "source": "exa",
                    "snippet": "Exa only note about KV cache latency.",
                },
                {
                    "kind": "web",
                    "url": "https://consensus.dev/bench?fbclid=999",
                    "title": "Consensus Bench Full Title",
                    "source": "exa",
                    "snippet": "Tail p99 latency under 128k context improved by 35%.",
                    "published": "2026-02-10",
                },
            ],
            "hn": [
                {
                    "kind": "web",
                    "url": "https://consensus.dev/bench/",
                    "title": "Consensus Bench",
                    "source": "hn",
                    "snippet": "HN discussion confirms p99 latency win.",
                    "metrics": {"hn_points": 320, "comments": 95},
                },
            ],
        }
        ranked = quick.merge_and_rank(results, objective="KV cache latency benchmark")
        self.assertEqual(len(ranked), 3)
        top = ranked[0]
        self.assertEqual(top["canonical_url"], "https://consensus.dev/bench")
        self.assertEqual(top["sources"], ["parallel", "exa", "hn"])
        self.assertEqual(top["multi_source_hits"], 3)
        self.assertEqual(top["metrics"]["hn_points"], 320)
        self.assertEqual(top["published"], "2026-02-10")
        self.assertGreater(top["rrf_score"], ranked[1]["rrf_score"])

    def test_concurrent_fanout_and_hard_timeout_circuit_breaker(self):
        release_slow = threading.Event()

        def fast_parallel(intent, timeout):
            return [
                {
                    "kind": "web",
                    "url": "https://fast.dev/doc",
                    "title": "Fast Doc",
                    "source": "parallel",
                    "snippet": "Fast result on radix attention memory reuse.",
                }
            ]

        def slow_exa(intent, timeout):
            # Blocks far longer than hard timeout; must NOT block completion
            release_slow.wait(timeout=3.0)
            return []

        def broken_github(intent, timeout):
            raise core.Fail("rate limited 403")

        def fast_hn(intent, timeout):
            return [
                {
                    "kind": "web",
                    "url": "https://fast.dev/doc?utm_source=hn",
                    "title": "Fast Doc",
                    "source": "hn",
                    "snippet": "HN thread discussing radix attention.",
                    "metrics": {"hn_points": 150},
                }
            ]

        fake_runners = {
            "parallel": fast_parallel,
            "exa": slow_exa,
            "github": broken_github,
            "hn": fast_hn,
        }
        intent = SimpleNamespace(
            objective="radix attention memory reuse",
            queries=["radix attention"],
            entities=[],
            english_terms=["radix attention"],
            deep=False,
            top=5,
        )
        t0 = time.monotonic()
        try:
            res_by_ch, status = quick.run_channels_concurrently(
                ["parallel", "exa", "github", "hn"],
                intent,
                timeout=0.25,
                runners=fake_runners,
            )
            elapsed = time.monotonic() - t0
        finally:
            release_slow.set()

        # Circuit breaker must finish promptly instead of waiting 3.0s for slow_exa
        self.assertLess(elapsed, 1.0, f"Timed-out channel blocked execution ({elapsed:.2f}s)")
        self.assertEqual(status["parallel"]["status"], "ok")
        self.assertEqual(status["hn"]["status"], "ok")
        self.assertEqual(status["exa"]["status"], "timeout")
        self.assertEqual(status["github"]["status"], "error")
        self.assertIn("parallel", res_by_ch)
        self.assertIn("hn", res_by_ch)
        self.assertTrue(any("exa" in w and "timed out" in w for w in core.WARNINGS))
        self.assertTrue(any("github" in w and "rate limited" in w for w in core.WARNINGS))

    def test_objective_anchored_verbatim_snippet_ignores_rewritten_queries(self):
        source_text = (
            "Welcome to our company blog with newsletter signups and navigation links. "
            "SGLang introduces RadixAttention for prefix caching across multi-turn prompts. "
            "On Llama-3-70B, cold-start container boot time takes 18 seconds in Kubernetes. "
            "Under 128k shared-prefix workloads, KV cache hit rate reaches 89% and cuts p99 latency by 3.1x. "
            "Footer copyright 2026 All rights reserved."
        )
        # Objective asks specifically about Kubernetes cold-start boot time, NOT prefix caching
        objective = "Kubernetes cold-start container boot time on Llama-3-70B"
        snippet, score = quick.extract_verbatim_snippet(source_text, objective, max_chars=140)
        self.assertGreater(score, 0.0)
        self.assertIn("cold-start container boot time takes 18 seconds in Kubernetes", snippet)
        # Every selected sentence must be verbatim from source_text
        for piece in [p.strip() for p in snippet.split("...") if p.strip()]:
            self.assertIn(piece.rstrip("…"), source_text)

    def test_english_term_projection_blocks_raw_chinese_for_github_hn(self):
        objective = "请对比 vLLM 和 SGLang 在多轮对话 KV Cache 复用时的吞吐量与显存瓶颈"
        queries = ["vllm sglang benchmark", "多轮对话 KV cache 复用优化"]
        entities = ["vllm-project/vllm", "sgl-project/sglang"]
        terms = quick.project_english_terms(objective, queries, entities)
        self.assertTrue(len(terms) >= 2)
        for t in terms:
            self.assertIsNone(quick.CJK_RE.search(t), f"CJK leaked into English term: {t!r}")
        self.assertIn("vllm-project/vllm", terms)
        self.assertIn("vllm sglang benchmark", terms)

    def test_top3_github_auto_verification_and_stdout_budget_cap(self):
        fake_channels = {
            "parallel": lambda intent, timeout: [
                {
                    "kind": "web",
                    "url": "https://github.com/acme/alpha-engine",
                    "title": "acme/alpha-engine",
                    "source": "parallel",
                    "snippet": "Alpha engine delivers 2.4x inference throughput on H100. " + ("Extra filler text. " * 60),
                },
                {
                    "kind": "web",
                    "url": "https://docs.example.org/guide",
                    "title": "Guide",
                    "source": "parallel",
                    "snippet": "Guide details inference throughput tuning. " + ("Long documentation body. " * 60),
                },
                {
                    "kind": "web",
                    "url": "https://github.com/acme/beta-engine",
                    "title": "acme/beta-engine",
                    "source": "parallel",
                    "snippet": "Beta engine benchmarks. " + ("More details here. " * 60),
                },
                {
                    "kind": "web",
                    "url": "https://github.com/acme/rank4-repo",
                    "title": "acme/rank4-repo",
                    "source": "parallel",
                    "snippet": "Rank 4 repo should NOT trigger top-3 auto-verify.",
                },
            ],
            "exa": lambda intent, timeout: [
                {
                    "kind": "web",
                    "url": "https://github.com/acme/alpha-engine?utm_source=exa",
                    "title": "acme/alpha-engine",
                    "source": "exa",
                    "snippet": "Alpha engine supports FP8 KV quantization.",
                }
            ],
            "github": lambda intent, timeout: [],
            "hn": lambda intent, timeout: [],
        }

        verified_calls: list[tuple[str, str]] = []

        def fake_verify(owner: str, repo: str, timeout: float):
            verified_calls.append((owner, repo))
            return {
                "item": {
                    "kind": "repo",
                    "id": f"gh:{owner}/{repo}",
                    "title": f"{owner}/{repo}",
                    "url": f"https://github.com/{owner}/{repo}",
                    "updated": "2026-11-28",
                    "metrics": {"stars": 12450, "forks": 980},
                    "extra": {"language": "Python", "license": "Apache-2.0"},
                },
                "readme": (
                    "# Engine\n"
                    "Installation instructions for Linux.\n"
                    "Benchmark: Alpha engine achieves 2.4x inference throughput with FP8 KV quantization on H100.\n"
                    "License Apache 2.0."
                ),
            }

        with mock.patch.dict(quick.CHANNEL_RUNNERS, fake_channels), mock.patch.object(
            quick, "verify_github_repo", side_effect=fake_verify
        ):
            code, data, raw_stdout = _run_quick_main([
                "--objective", "inference throughput FP8 KV quantization",
                "--queries", "q1", "q2", "q3", "q4", "q5",
                "--sources", "web,github,hn",
                "--max-chars", "2200",
                "--top", "4",
            ])

        self.assertEqual(code, 0)
        # 5 queries should warn and cap at 4
        self.assertEqual(len(data["queries"]), 4)
        self.assertTrue(any("capped from 5 to 4" in w for w in data["warnings"]))
        # Top-3 GitHub auto-verify should hit alpha-engine and beta-engine, NOT rank4-repo
        self.assertIn(("acme", "alpha-engine"), verified_calls)
        self.assertIn(("acme", "beta-engine"), verified_calls)
        self.assertNotIn(("acme", "rank4-repo"), verified_calls)
        # First item has live verified stars and updated date
        first = data["items"][0]
        self.assertEqual(first["metrics"]["stars"], 12450)
        self.assertEqual(first["updated"], "2026-11-28")
        # Strict stdout budget enforced
        self.assertLessEqual(len(raw_stdout), 2200, f"stdout exceeded budget: {len(raw_stdout)}")

    def test_save_store_cross_run_dedup_and_zero_network_read_drilldown(self):
        with tempfile.TemporaryDirectory(prefix="quick-ev-") as tmpdir:
            run1_channels = {
                "parallel": lambda intent, timeout: [
                    {
                        "kind": "web",
                        "url": "https://bench.ai/report?utm_source=parallel",
                        "title": "Bench Report",
                        "source": "parallel",
                        "snippet": (
                            "Intro paragraph setting up the hardware testbed on 8xH100. "
                            "Memory footprint dropped from 64GB to 28GB using paged attention. "
                            "Latency remained stable at 14ms per output token across 32 concurrent users. "
                            "Closing notes on deployment."
                        ),
                    }
                ],
                "exa": lambda intent, timeout: [
                    {
                        "kind": "web",
                        "url": "https://other.ai/pitfalls",
                        "title": "Production Pitfalls",
                        "source": "exa",
                        "snippet": "OOM crashes occur when max_num_batched_tokens exceeds 65536 without chunked prefill.",
                    }
                ],
            }
            with mock.patch.dict(quick.CHANNEL_RUNNERS, run1_channels):
                code1, out1, _ = _run_quick_main([
                    "--objective", "paged attention memory footprint",
                    "--sources", "web",
                    "--save-store", tmpdir,
                    "--question-id", "Q1",
                ])
            self.assertEqual(code1, 0)
            self.assertEqual(out1["store_count"], 2)
            ids_run1 = {it["canonical_url"]: it["evidence_id"] for it in out1["items"]}
            self.assertEqual(set(ids_run1.values()), {"E01", "E02"})
            bench_eid = ids_run1["https://bench.ai/report"]

            # Run 2: same canonical URL with different tracking param, new source (hn), new question-id Q3, extra text
            run2_channels = {
                "hn": lambda intent, timeout: [
                    {
                        "kind": "web",
                        "url": "http://www.bench.ai/report/?fbclid=xyz",
                        "title": "Bench Report",
                        "source": "hn",
                        "snippet": (
                            "Operators reported CUDA graph warmup adds 45 seconds during pod restart. "
                            "Disable enforce_eager only after verifying GPU memory headroom."
                        ),
                        "metrics": {"hn_points": 210},
                    }
                ],
            }
            with mock.patch.dict(quick.CHANNEL_RUNNERS, run2_channels):
                code2, out2, _ = _run_quick_main([
                    "--objective", "CUDA graph warmup pod restart",
                    "--sources", "hn",
                    "--save-store", tmpdir,
                    "--question-id", "Q3",
                ])
            self.assertEqual(code2, 0)
            # Still 2 unique records on disk (no duplicates!)
            self.assertEqual(out2["store_count"], 2)
            # Stable evidence_id preserved and question_ids merged
            self.assertEqual(out2["items"][0]["evidence_id"], bench_eid)
            self.assertEqual(out2["items"][0]["question_ids"], ["Q1", "Q3"])

            # Verify evidence.jsonl on disk has 2 lines and preserved BOTH run1 + run2 raw_text
            store_file = os.path.join(tmpdir, "evidence.jsonl")
            with open(store_file, encoding="utf-8") as f:
                disk_rows = [json.loads(line) for line in f if line.strip()]
            self.assertEqual(len(disk_rows), 2)
            merged_rec = next(r for r in disk_rows if r["evidence_id"] == bench_eid)
            self.assertEqual(merged_rec["question_ids"], ["Q1", "Q3"])
            self.assertEqual(merged_rec["sources"], ["parallel", "hn"])
            self.assertIn("64GB to 28GB", merged_rec["raw_text"])
            self.assertIn("CUDA graph warmup adds 45 seconds", merged_rec["raw_text"])

            # Zero-network drill-down (`read` by --id and by --question-id): fail hard if any HTTP is called!
            with mock.patch.object(core, "http", side_effect=AssertionError("read must not call network")):
                code_r1, read1, raw_r1 = _run_quick_main([
                    "read",
                    "--store", tmpdir,
                    "--id", bench_eid,
                    "--goal", "memory footprint 28GB paged attention",
                    "--max-chars", "1600",
                    "--window", "1",
                ])
                self.assertEqual(code_r1, 0)
                self.assertEqual(read1["matched"], 1)
                self.assertEqual(read1["items"][0]["evidence_id"], bench_eid)
                self.assertIn("Memory footprint dropped from 64GB to 28GB", read1["items"][0]["snippet"])
                # +-1 context window should include neighbor sentence (Intro or Latency)
                self.assertTrue(
                    "8xH100" in read1["items"][0]["snippet"] or "14ms per output token" in read1["items"][0]["snippet"]
                )
                self.assertLessEqual(len(raw_r1), 1600)

                # Drill-down alias + --question-id filter
                code_r2, read2, _ = _run_quick_main([
                    "drill-down",
                    "--store", tmpdir,
                    "--question-id", "Q3",
                    "--goal", "CUDA graph warmup pod restart",
                    "--max-chars", "1400",
                ])
                self.assertEqual(code_r2, 0)
                self.assertEqual(read2["matched"], 1)
                self.assertIn("CUDA graph warmup adds 45 seconds", read2["items"][0]["snippet"])

    def test_channel_projections_parallel_exa_deep_and_positional_query(self):
        captured: dict[str, dict] = {}

        def fake_post(url, body, **kw):
            if "api.parallel.ai" in url:
                captured["parallel"] = {"body": body, "timeout": kw.get("timeout"), "retries": kw.get("retries")}
                return {"results": [{"url": "https://p.dev/a", "title": "P", "excerpts": ["Parallel hit"]}]}
            if "api.exa.ai" in url:
                captured["exa"] = {"body": body, "timeout": kw.get("timeout"), "retries": kw.get("retries")}
                return {"results": [{"url": "https://e.dev/b", "title": "E", "highlights": ["Exa hit"]}]}
            raise AssertionError(f"unexpected URL {url}")

        with mock.patch.object(core, "secret", side_effect=lambda k: "test-key" if k in ("PARALLEL_API_KEY", "EXA_API_KEY") else None), \
             mock.patch.object(core, "post_json", side_effect=fake_post), \
             mock.patch.object(core, "account"):
            # Positional query fallback + default fast mode (Exa auto)
            code1, out1, _ = _run_quick_main(["vllm vs sglang", "--sources", "web", "--timeout", "1.5"])
            self.assertEqual(code1, 0)
            self.assertEqual(out1["objective"], "vllm vs sglang")
            self.assertEqual(out1["mode"], "fast")
            self.assertEqual(captured["exa"]["body"]["type"], "auto")
            self.assertEqual(captured["parallel"]["body"]["search_queries"], ["vllm vs sglang"])
            self.assertEqual(captured["parallel"]["retries"], 0)

            # Explicit --deep + multi-query single-request Parallel fan-out
            code2, out2, _ = _run_quick_main([
                "--objective", "compare prefix caching",
                "--queries", "radix attention", "paged attention",
                "--sources", "web",
                "--deep",
            ])
            self.assertEqual(code2, 0)
            self.assertEqual(out2["mode"], "deep")
            self.assertEqual(captured["exa"]["body"]["type"], "deep")
            self.assertEqual(captured["parallel"]["body"]["search_queries"], ["radix attention", "paged attention"])

    def test_cross_vault_reuse_exact_url_skip_refetch_and_semantic_reuse(self):
        with tempfile.TemporaryDirectory(prefix="quick-reuse-test-") as tmpdir:
            vault_root = os.path.join(tmpdir, "vaults")
            prior_vault = os.path.join(vault_root, "prior-serving-vault")
            target_vault = os.path.join(vault_root, "new-agent-vault")
            os.makedirs(prior_vault, exist_ok=True)
            os.makedirs(target_vault, exist_ok=True)

            # Populate prior vault with:
            # 1) Cached GitHub repo (exact URL match -> must hydrate & skip live verify_github_repo!)
            # 2) High-relevance prior benchmark article (not in live search -> semantic/token reuse!)
            # 3) Unrelated cooking recipe (noise -> must NOT be reused!)
            prior_records = [
                {
                    "evidence_id": "E01",
                    "key": "gh:sgl-project/sglang",
                    "canonical_url": "https://github.com/sgl-project/sglang",
                    "url": "https://github.com/sgl-project/sglang",
                    "kind": "repo",
                    "title": "sgl-project/sglang",
                    "updated": "2026-12-09",
                    "sources": ["github", "parallel"],
                    "multi_source_hits": 2,
                    "metrics": {"stars": 19500, "forks": 2100},
                    "extra": {"github_verified": True},
                    "raw_text": "SGLang RadixAttention prefix caching cuts multi-turn latency by 2.9x on H100.",
                    "readme": "SGLang README: RadixAttention shares KV cache trees across multi-turn requests with zero copy.",
                },
                {
                    "evidence_id": "E02",
                    "key": "url:https://bench.example.dev/radix-kv-128k",
                    "canonical_url": "https://bench.example.dev/radix-kv-128k",
                    "url": "https://bench.example.dev/radix-kv-128k",
                    "kind": "web",
                    "title": "SGLang RadixAttention KV Cache Prefix Benchmark at 128K",
                    "published": "2026-11-15",
                    "sources": ["exa"],
                    "multi_source_hits": 1,
                    "objectives": ["compare SGLang RadixAttention KV cache prefix hit rate"],
                    "raw_text": (
                        "In 128K multi-turn benchmarks, SGLang RadixAttention achieves 88% KV cache prefix hit rate "
                        "and 2.6x higher throughput than baseline decoding."
                    ),
                },
                {
                    "evidence_id": "E03",
                    "key": "url:https://recipes.example.dev/sourdough",
                    "canonical_url": "https://recipes.example.dev/sourdough",
                    "url": "https://recipes.example.dev/sourdough",
                    "kind": "web",
                    "title": "Artisan Sourdough Bread Baking Guide",
                    "sources": ["parallel"],
                    "raw_text": "Mix flour, water, salt, and starter levain; ferment overnight at room temperature.",
                },
            ]
            with open(os.path.join(prior_vault, "evidence.jsonl"), "w", encoding="utf-8") as f:
                for rec in prior_records:
                    f.write(json.dumps(rec, ensure_ascii=False) + "\n")

            # Live search returns ONLY the GitHub URL (without stars/readme) + a brand-new URL
            fake_channels = {
                "parallel": lambda intent, timeout: [
                    {
                        "kind": "web",
                        "url": "https://github.com/SGL-Project/sglang.git?utm_source=test",
                        "title": "SGLang GitHub",
                        "source": "parallel",
                        "snippet": "SGLang fast serving framework.",
                    },
                    {
                        "kind": "web",
                        "url": "https://fresh.example.dev/new-blog",
                        "title": "Fresh Serving Notes",
                        "source": "parallel",
                        "snippet": "Fresh analysis of KV cache prefix sharing in 2026.",
                    },
                ],
                "exa": lambda intent, timeout: [],
                "github": lambda intent, timeout: [],
                "hn": lambda intent, timeout: [],
            }

            with mock.patch.dict(quick.CHANNEL_RUNNERS, fake_channels), \
                 mock.patch.object(quick, "verify_github_repo") as mock_verify:
                code, out, _ = _run_quick_main([
                    "--objective", "SGLang RadixAttention KV cache prefix hit rate benchmark",
                    "--queries", "sglang radixattention kv cache benchmark",
                    "--entities", "sgl-project/sglang",
                    "--sources", "web",
                    "--save-store", target_vault,
                    "--question-id", "Q2",
                    "--reuse-from", vault_root,
                ])

            self.assertEqual(code, 0)
            # Exact-URL cached GitHub repo already has stars + updated + readme -> MUST NOT refetch!
            mock_verify.assert_not_called()

            # Check explicit reuse metrics in stdout JSON
            self.assertIn("reuse", out)
            reuse = out["reuse"]
            self.assertGreaterEqual(reuse["reused_count"], 2)
            self.assertEqual(reuse["reused_from_vaults"], ["prior-serving-vault"])
            self.assertGreaterEqual(reuse["skipped_refetches"], 1)
            self.assertGreaterEqual(len(reuse["reused_ids"]), 2)

            # Check returned items include both exact-URL hydrated repo and semantic reused benchmark, NOT sourdough
            urls = {it["url"] for it in out["items"]}
            self.assertIn("https://github.com/sgl-project/sglang", urls)
            self.assertIn("https://bench.example.dev/radix-kv-128k", urls)
            self.assertNotIn("https://recipes.example.dev/sourdough", urls)

            by_url = {it["url"]: it for it in out["items"]}
            gh_item = by_url["https://github.com/sgl-project/sglang"]
            self.assertEqual(gh_item["metrics"]["stars"], 19500)
            self.assertEqual(gh_item["reused_from_vault"], "prior-serving-vault")
            self.assertEqual(gh_item["reused_from_evidence_id"], "E01")
            self.assertIn("RadixAttention", gh_item.get("readme_excerpt", ""))

            sem_item = by_url["https://bench.example.dev/radix-kv-128k"]
            self.assertEqual(sem_item["reused_from_vault"], "prior-serving-vault")
            self.assertEqual(sem_item["reused_from_evidence_id"], "E02")

            # Verify persisted evidence.jsonl in target_vault has reuse tags & updated question_ids
            persisted = quick._read_jsonl(os.path.join(target_vault, "evidence.jsonl"))
            self.assertEqual(len(persisted), 3)
            persisted_by_url = {r["canonical_url"]: r for r in persisted}
            self.assertEqual(persisted_by_url["https://github.com/sgl-project/sglang"]["reused_from_vault"], "prior-serving-vault")
            self.assertEqual(persisted_by_url["https://github.com/sgl-project/sglang"]["reused_from_evidence_id"], "E01")
            self.assertEqual(persisted_by_url["https://github.com/sgl-project/sglang"]["question_ids"], ["Q2"])
            self.assertEqual(persisted_by_url["https://bench.example.dev/radix-kv-128k"]["reused_from_vault"], "prior-serving-vault")
            self.assertEqual(persisted_by_url["https://bench.example.dev/radix-kv-128k"]["reused_from_evidence_id"], "E02")
            self.assertEqual(persisted_by_url["https://bench.example.dev/radix-kv-128k"]["question_ids"], ["Q2"])

    def test_default_timeout_is_8_seconds_and_cli_override_works(self):
        self.assertEqual(quick.DEFAULT_TIMEOUT, 8.0)
        parser = quick.build_parser()
        default_args = parser.parse_args(["search", "test query"])
        self.assertEqual(default_args.timeout, 8.0)
        custom_args = parser.parse_args(["search", "test query", "--timeout", "1.5"])
        self.assertEqual(custom_args.timeout, 1.5)

    def test_default_auto_reuse_without_save_store_and_no_reuse_opt_out(self):
        with tempfile.TemporaryDirectory(prefix="quick-auto-reuse-") as tmpdir:
            vault_root = os.path.join(tmpdir, "vaults")
            prior_vault = os.path.join(vault_root, "mcp-vs-cli-agent-tools")
            os.makedirs(prior_vault, exist_ok=True)

            prior_records = [
                {
                    "evidence_id": "E01",
                    "key": "gh:modelcontextprotocol/servers",
                    "canonical_url": "https://github.com/modelcontextprotocol/servers",
                    "url": "https://github.com/modelcontextprotocol/servers",
                    "kind": "repo",
                    "title": "modelcontextprotocol/servers",
                    "updated": "2026-12-09",
                    "sources": ["github", "parallel"],
                    "multi_source_hits": 2,
                    "metrics": {"stars": 42000, "forks": 4100},
                    "extra": {"github_verified": True},
                    "raw_text": "Official MCP reference servers and schema definitions.",
                    "readme": "Model Context Protocol reference servers supporting stdio and HTTP transports.",
                },
                {
                    "evidence_id": "E02",
                    "key": "url:https://bench.example.dev/mcp-cli-token-tax",
                    "canonical_url": "https://bench.example.dev/mcp-cli-token-tax",
                    "url": "https://bench.example.dev/mcp-cli-token-tax",
                    "kind": "web",
                    "title": "MCP vs CLI Tool Schema Token Tax Benchmark",
                    "published": "2026-11-20",
                    "sources": ["exa", "parallel"],
                    "multi_source_hits": 2,
                    "objectives": ["MCP vs CLI context token overhead benchmark"],
                    "raw_text": (
                        "Full MCP JSON schema preloading adds 55k tokens per turn compared to lightweight CLI tool "
                        "discovery, reducing tool selection accuracy under long context windows."
                    ),
                },
            ]
            with open(os.path.join(prior_vault, "evidence.jsonl"), "w", encoding="utf-8") as f:
                for rec in prior_records:
                    f.write(json.dumps(rec, ensure_ascii=False) + "\n")

            fake_channels = {
                "parallel": lambda intent, timeout: [
                    {
                        "kind": "web",
                        "url": "https://github.com/modelcontextprotocol/servers?utm_source=test",
                        "title": "MCP Servers Repo",
                        "source": "parallel",
                        "snippet": "MCP servers repository.",
                    },
                    {
                        "kind": "web",
                        "url": "https://fresh.example.dev/new-mcp-post",
                        "title": "Fresh MCP CLI Notes",
                        "source": "parallel",
                        "snippet": "Comparing MCP and CLI tool discovery latency.",
                    },
                ],
                "exa": lambda intent, timeout: [],
                "github": lambda intent, timeout: [],
                "hn": lambda intent, timeout: [],
            }

            # 1) Ad-hoc search WITHOUT --save-store and WITHOUT --reuse-from -> auto-reuses MOYU_VAULT_ROOT!
            with mock.patch.dict(os.environ, {"MOYU_VAULT_ROOT": vault_root}, clear=False), \
                 mock.patch.dict(quick.CHANNEL_RUNNERS, fake_channels), \
                 mock.patch.object(quick, "verify_github_repo") as mock_verify:
                code, out, _ = _run_quick_main([
                    "--objective", "MCP vs CLI tool schema context token overhead benchmark",
                    "--queries", "mcp cli token tax benchmark",
                    "--sources", "web",
                ])

            self.assertEqual(code, 0)
            mock_verify.assert_not_called()
            self.assertNotIn("store", out)
            self.assertIn("reuse", out)
            self.assertEqual(out["reuse"]["mode"], "auto")
            self.assertGreaterEqual(out["reuse"]["reused_count"], 2)
            self.assertEqual(out["reuse"]["reused_from_vaults"], ["mcp-vs-cli-agent-tools"])
            self.assertGreaterEqual(out["reuse"]["skipped_refetches"], 1)

            by_url = {it["url"]: it for it in out["items"]}
            self.assertIn("https://github.com/modelcontextprotocol/servers", by_url)
            self.assertEqual(by_url["https://github.com/modelcontextprotocol/servers"]["cache_hit"], True)
            self.assertEqual(
                by_url["https://github.com/modelcontextprotocol/servers"]["reused_from_vault"],
                "mcp-vs-cli-agent-tools",
            )
            self.assertIn("https://bench.example.dev/mcp-cli-token-tax", by_url)
            self.assertEqual(by_url["https://bench.example.dev/mcp-cli-token-tax"]["cache_hit"], True)
            self.assertEqual(
                by_url["https://bench.example.dev/mcp-cli-token-tax"]["reused_from_vault"],
                "mcp-vs-cli-agent-tools",
            )

            # 2) Auto-reuse WITH --save-store (excludes target store itself, still reuses sibling vaults)
            target_vault = os.path.join(vault_root, "new-target-vault")
            os.makedirs(target_vault, exist_ok=True)
            with mock.patch.dict(os.environ, {"MOYU_VAULT_ROOT": vault_root}, clear=False), \
                 mock.patch.dict(quick.CHANNEL_RUNNERS, fake_channels), \
                 mock.patch.object(quick, "verify_github_repo") as mock_verify_save:
                code_s, out_s, _ = _run_quick_main([
                    "--objective", "MCP vs CLI tool schema context token overhead benchmark",
                    "--queries", "mcp cli token tax benchmark",
                    "--sources", "web",
                    "--save-store", target_vault,
                    "--question-id", "Q1",
                ])

            self.assertEqual(code_s, 0)
            mock_verify_save.assert_not_called()
            self.assertEqual(out_s["reuse"]["mode"], "auto")
            self.assertGreaterEqual(out_s["reuse"]["reused_count"], 2)
            self.assertIn("store", out_s)
            self.assertEqual(out_s["question_id"], "Q1")

            # 3) Same search with --no-reuse -> disables auto-reuse completely and calls live GitHub verify
            with mock.patch.dict(os.environ, {"MOYU_VAULT_ROOT": vault_root}, clear=False), \
                 mock.patch.dict(quick.CHANNEL_RUNNERS, fake_channels), \
                 mock.patch.object(quick, "verify_github_repo", return_value=None) as mock_verify2:
                code2, out2, _ = _run_quick_main([
                    "--objective", "MCP vs CLI tool schema context token overhead benchmark",
                    "--queries", "mcp cli token tax benchmark",
                    "--sources", "web",
                    "--no-reuse",
                ])

            self.assertEqual(code2, 0)
            mock_verify2.assert_called_once_with("modelcontextprotocol", "servers", quick.DEFAULT_TIMEOUT)
            self.assertNotIn("reuse", out2)
            urls2 = {it["url"] for it in out2["items"]}
            self.assertNotIn("https://bench.example.dev/mcp-cli-token-tax", urls2)
            for it in out2["items"]:
                self.assertNotIn("cache_hit", it)
                self.assertNotIn("reused_from_vault", it)

            # 4) Error-as-Hint includes ok:false and fix command on missing objective/query
            code3, err3, _ = _run_quick_main(["search", "--top", "3"])
            self.assertEqual(code3, 2)
            self.assertEqual(err3["ok"], False)
            self.assertIn("fix", err3)
            self.assertTrue(err3["fix"].startswith("moyu search"))

    def test_next_guidance_in_save_store_adhoc_and_read(self):
        fake_channels = {
            "parallel": lambda intent, timeout: [
                {
                    "kind": "web",
                    "url": "https://bench.example.dev/kv-opt",
                    "title": "KV Cache Opt Bench",
                    "source": "parallel",
                    "snippet": "KV cache compression cut memory by 52% on H100.",
                }
            ],
            "exa": lambda intent, timeout: [],
        }
        with tempfile.TemporaryDirectory(prefix="quick-next-") as td:
            store_dir = os.path.join(td, "kv-vault")

            # 1) Search with --save-store + --question-id -> points to moyu qgraph record
            with mock.patch.dict(quick.CHANNEL_RUNNERS, fake_channels):
                code1, out1, _ = _run_quick_main([
                    "--objective", "KV cache compression benchmark",
                    "--queries", "kv cache compression h100",
                    "--sources", "web",
                    "--save-store", store_dir,
                    "--question-id", "Q2",
                ])
            self.assertEqual(code1, 0)
            self.assertIn("next", out1)
            self.assertIn("moyu qgraph record", out1["next"])
            self.assertIn("--id Q2", out1["next"])
            self.assertIn("E01", out1["next"])

            # 2) Ad-hoc search (no --save-store) -> points to verbatim synthesis + moyu playbook get question-graph
            with mock.patch.dict(quick.CHANNEL_RUNNERS, fake_channels):
                code2, out2, _ = _run_quick_main([
                    "--objective", "KV cache compression benchmark",
                    "--queries", "kv cache compression h100",
                    "--sources", "web",
                ])
            self.assertEqual(code2, 0)
            self.assertIn("next", out2)
            self.assertIn("moyu playbook get question-graph", out2["next"])

            # 3) Zero-network read -> instructs verbatim quote citation
            code3, out3, _ = _run_quick_main([
                "read", "--store", store_dir, "--id", "E01", "--goal", "memory compression",
            ])
            self.assertEqual(code3, 0)
            self.assertIn("next", out3)
            self.assertIn("verbatim quotes", out3["next"])

    def test_read_cache_index_upsert_lazy_backfill_and_search(self):
        with tempfile.TemporaryDirectory(prefix="quick-readcache-") as td:
            with mock.patch.dict(os.environ, {"XDG_CACHE_HOME": td}, clear=False):
                rc_root = core.read_cache_root()
                pdf_dir = os.path.join(rc_root, "pdf")
                fetch_dir = os.path.join(rc_root, "fetch")
                os.makedirs(pdf_dir, exist_ok=True)
                os.makedirs(fetch_dir, exist_ok=True)

                # Seed a pre-manifest hashed PDF file (no index.jsonl yet!)
                pre_sha = "a" * 64
                with open(os.path.join(pdf_dir, f"{pre_sha}.json"), "w", encoding="utf-8") as f:
                    json.dump({
                        "query": ["How do reasoning retrievers improve agentic search?"],
                        "provider": "alphaxiv",
                        "paper": "2605.04018v1",
                        "items": [{
                            "kind": "page",
                            "id": "arxiv:2605.04018v1#p1",
                            "title": "2605.04018v1 p.1",
                            "url": "https://www.alphaxiv.org/abs/2605.04018v1",
                            "snippet": "Reasoning-Intensive Retrievers in Agentic Search\nBM25 lags behind reasoning retrievers by 18% on multi-hop QA.",
                        }],
                    }, f)

                # Lazy backfill creates index.jsonl and makes pre-existing file searchable
                info = core.ensure_read_cache_index()
                self.assertEqual(info["indexed_new"], 1)
                self.assertEqual(info["total"], 1)
                self.assertTrue(os.path.isfile(core.read_cache_index_path()))

                hits_id = core.search_read_cache("2605.04018")
                self.assertEqual(len(hits_id), 1)
                self.assertEqual(hits_id[0]["sha256"], pre_sha)
                self.assertEqual(hits_id[0]["arxiv_id"], "2605.04018")
                self.assertIn("Reasoning-Intensive Retrievers", hits_id[0]["title"])
                self.assertGreaterEqual(hits_id[0]["score"], 20.0)

                # cache_put writes fetch file and atomically upserts index.jsonl
                new_sha = core.cache_put(
                    "fetch",
                    {"urls": ["https://docs.sglang.io/speculative"], "objective": "speculative", "max_chars": 2000, "provider": "auto"},
                    {
                        "query": ["https://docs.sglang.io/speculative"],
                        "provider": "parallel",
                        "items": [{
                            "kind": "page",
                            "id": "url:https://docs.sglang.io/speculative",
                            "title": "Speculative Decoding Guide",
                            "url": "https://docs.sglang.io/speculative",
                            "snippet": "EAGLE speculative decoding speeds up H100 token generation by 2.3x.",
                        }],
                    },
                )
                self.assertTrue(new_sha and len(new_sha) == 64)
                hits_fetch = core.search_read_cache("speculative decoding EAGLE")
                self.assertEqual(len(hits_fetch), 1)
                self.assertEqual(hits_fetch[0]["sha256"], new_sha)
                self.assertEqual(hits_fetch[0]["namespace"], "fetch")

    def test_min_interval_populated_github_403_and_arxiv_retries_zero(self):
        # MIN_INTERVAL populated for all target hosts
        for host in ("api.github.com", "export.arxiv.org", "api.alphaxiv.org", "huggingface.co"):
            self.assertIn(host, core.MIN_INTERVAL)
            self.assertGreater(core.MIN_INTERVAL[host], 0.0)

        # GitHub HTTP 403 -> channel status rate_limited=True and skips enrich_top_github_repos
        def gh_403(intent, timeout):
            raise core.HttpFail("api.github.com: HTTP 403: API rate limit exceeded", status=403)

        fake_channels = {
            "parallel": lambda intent, timeout: [
                {
                    "kind": "web",
                    "url": "https://github.com/org/demo",
                    "title": "org/demo",
                    "source": "parallel",
                    "snippet": "Demo repo.",
                }
            ],
            "exa": lambda intent, timeout: [],
            "github": gh_403,
            "hn": lambda intent, timeout: [],
        }
        with mock.patch.dict(quick.CHANNEL_RUNNERS, fake_channels), \
             mock.patch.object(quick, "verify_github_repo") as mock_verify:
            code, out, _ = _run_quick_main([
                "--objective", "demo repo",
                "--queries", "org demo",
                "--sources", "web,github",
            ])
        self.assertEqual(code, 0)
        self.assertEqual(out["channels"]["github"]["status"], "rate_limited")
        self.assertTrue(out["channels"]["github"]["rate_limited"])
        self.assertEqual(out["channels"]["github"]["http_status"], 403)
        self.assertTrue(any("rate-limited" in w for w in out["warnings"]))
        mock_verify.assert_not_called()

        # fetch_arxiv passes retries=0 to alphaxiv_call
        captured_retries = []
        def fake_ax(tool, args, timeout=60, retries=None):
            captured_retries.append(retries)
            return ""
        intent = SimpleNamespace(objective="attention", english_terms=["attention"], top=5)
        with mock.patch.object(core, "secret", side_effect=lambda k: "ax-key" if k == "ALPHAXIV_API_KEY" else None), \
             mock.patch.object(quick.alphaxiv_op, "alphaxiv_call", side_effect=fake_ax), \
             mock.patch.object(core, "get_json", return_value=[]), \
             mock.patch.object(core, "http", return_value=SimpleNamespace(text="<feed xmlns='http://www.w3.org/2005/Atom'/>")):
            quick.fetch_arxiv(intent, timeout=2.0)
        self.assertEqual(captured_retries, [0])

    def test_reuse_ttl_reuse_first_short_circuit_and_fetch_fulltext(self):
        with tempfile.TemporaryDirectory(prefix="quick-phase1-") as td:
            vault_root = os.path.join(td, "vaults")
            v_old = os.path.join(vault_root, "old-vault")
            os.makedirs(v_old, exist_ok=True)
            cache_home = os.path.join(td, "xdg-cache")

            fresh_ts = "2099-01-01T00:00:00+00:00"
            stale_ts = "2020-01-01T00:00:00+00:00"
            records = [
                {
                    "evidence_id": "E01",
                    "key": "url:https://ex.dev/stale",
                    "canonical_url": "https://ex.dev/stale",
                    "title": "Stale KV Cache Context Compression Benchmark",
                    "raw_text": "KV cache context compression saves memory.",
                    "last_seen": stale_ts,
                },
                {
                    "evidence_id": "E02",
                    "key": "url:https://ex.dev/fresh1",
                    "canonical_url": "https://ex.dev/fresh1",
                    "title": "KV Cache Context Compression Study A",
                    "raw_text": "KV cache context compression cuts HBM bandwidth load by 40%.",
                    "last_seen": fresh_ts,
                },
                {
                    "evidence_id": "E03",
                    "key": "url:https://ex.dev/fresh2",
                    "canonical_url": "https://ex.dev/fresh2",
                    "title": "KV Cache Context Compression Study B",
                    "raw_text": "KV cache context compression preserves needle recall at 128K.",
                    "last_seen": fresh_ts,
                },
                {
                    "evidence_id": "E04",
                    "key": "url:https://ex.dev/fresh3",
                    "canonical_url": "https://ex.dev/fresh3",
                    "title": "KV Cache Context Compression Study C",
                    "raw_text": "KV cache context compression scales multi-turn serving.",
                    "last_seen": fresh_ts,
                },
            ]
            with open(os.path.join(v_old, "evidence.jsonl"), "w", encoding="utf-8") as f:
                for r in records:
                    f.write(json.dumps(r) + "\n")

            # 1) --reuse-first + --reuse-ttl short-circuits live channels & skips stale E01
            live_called = []
            def fail_if_called(intent, timeout):
                live_called.append(True)
                return []

            with mock.patch.dict(os.environ, {"MOYU_VAULT_ROOT": vault_root, "XDG_CACHE_HOME": cache_home}, clear=False), \
                 mock.patch.dict(quick.CHANNEL_RUNNERS, {"parallel": fail_if_called, "exa": fail_if_called}):
                code, out, _ = _run_quick_main([
                    "--objective", "KV cache context compression benchmark",
                    "--queries", "kv cache context compression",
                    "--sources", "web",
                    "--top", "6",
                    "--reuse-first",
                    "--reuse-ttl", "3600",
                    "--reuse-threshold", "4.0",
                ])
            self.assertEqual(code, 0)
            self.assertEqual(live_called, [])
            self.assertTrue(out.get("cache_short_circuit"))
            self.assertTrue(out["reuse"]["short_circuit"])
            self.assertEqual(out["channels"]["parallel"]["status"], "skipped_cache")
            urls = {it["url"] for it in out["items"]}
            self.assertNotIn("https://ex.dev/stale", urls)
            self.assertTrue({"https://ex.dev/fresh1", "https://ex.dev/fresh2", "https://ex.dev/fresh3"}.issubset(urls))

            # 2) --fetch-fulltext persists into read_cache + attaches read_cache_sha256 in evidence.jsonl
            target_vault = os.path.join(td, "ft-vault")
            fake_live = {
                "parallel": lambda intent, timeout: [{
                    "kind": "paper",
                    "url": "https://arxiv.org/abs/2601.12345",
                    "title": "Sample Paper",
                    "source": "parallel",
                    "snippet": "Short abstract snippet.",
                }],
                "exa": lambda intent, timeout: [],
            }
            def fake_web_fetch(a):
                payload = {
                    "query": a.url,
                    "provider": "parallel",
                    "items": [{
                        "kind": "page",
                        "id": "url:" + a.url[0],
                        "title": "Sample Paper HTML",
                        "url": a.url[0],
                        "snippet": "Full-text detail: throughput rose by 3.1x on H100 under 64K context with quantized KV cache.",
                    }],
                }
                core.cache_put(
                    "fetch",
                    {"urls": [core.canon_url(a.url[0])], "objective": a.objective or "", "max_chars": a.max_chars, "provider": a.provider},
                    payload,
                )
                return payload

            with mock.patch.dict(os.environ, {"MOYU_VAULT_ROOT": "", "XDG_CACHE_HOME": cache_home}, clear=False), \
                 mock.patch.dict(quick.CHANNEL_RUNNERS, fake_live), \
                 mock.patch.object(core, "secret", return_value=None), \
                 mock.patch.object(quick.web_op, "cmd_fetch", side_effect=fake_web_fetch):
                code_ft, out_ft, _ = _run_quick_main([
                    "--objective", "quantized KV cache throughput",
                    "--queries", "quantized kv cache",
                    "--sources", "web",
                    "--fetch-fulltext",
                    "--save-store", target_vault,
                    "--question-id", "Q1",
                ])
            self.assertEqual(code_ft, 0)
            self.assertIn("read_cache_sha256", out_ft["items"][0])
            self.assertEqual(len(out_ft["items"][0]["read_cache_sha256"]), 64)
            stored = quick._read_jsonl(os.path.join(target_vault, "evidence.jsonl"))
            self.assertEqual(stored[0]["read_cache_sha256"], out_ft["items"][0]["read_cache_sha256"])
            self.assertIn("3.1x on H100", stored[0]["raw_text"])
            self.assertTrue(os.path.isfile(os.path.join(cache_home, "topic-research", "read_cache", "index.jsonl")))

    def test_global_corpus_upsert_canon_id_backlinks_and_fulltext_promotion(self):
        # Deterministic corpus_safe_id and canon_id parity
        self.assertEqual(core.canon_id_for_url("https://arxiv.org/abs/2606.26479v2"), "arxiv:2606.26479")
        self.assertEqual(core.corpus_safe_id("arxiv:2606.26479"), "arxiv__2606.26479")
        self.assertEqual(core.canon_id_for_url("https://github.com/Owner/Repo.git/"), "gh:owner/repo")
        self.assertEqual(core.corpus_safe_id("gh:owner/repo"), "gh__owner__repo")
        generic_cid = core.canon_id_for_url("https://example.dev/blog/kv-cache?utm_source=x")
        self.assertRegex(generic_cid, r"^url:[0-9a-f]{12}$")
        self.assertEqual(core.corpus_safe_id(generic_cid), generic_cid.replace(":", "__"))

        with tempfile.TemporaryDirectory(prefix="quick-corpus-test-") as td:
            corpus_dir = os.path.join(td, "corpus")
            cache_home = os.path.join(td, "cache")
            vault_a = os.path.join(td, "vault-alpha")
            vault_b = os.path.join(td, "vault-beta")

            fake_live = {
                "parallel": lambda intent, timeout: [{
                    "kind": "paper",
                    "url": "https://arxiv.org/abs/2606.26479",
                    "title": "Content-Addressed Memory Paper",
                    "source": "parallel",
                    "snippet": "Abstract snippet on global corpus indexing.",
                }],
                "exa": lambda intent, timeout: [],
            }

            def fake_web_fetch(a):
                payload = {
                    "query": a.url,
                    "provider": "parallel",
                    "items": [{
                        "kind": "page",
                        "id": "url:" + a.url[0],
                        "title": "Content-Addressed Memory HTML",
                        "url": a.url[0],
                        "snippet": "# Full Text\n\nContent-addressed memory cuts duplicate paper reads by 78%.",
                    }],
                }
                core.cache_put(
                    "fetch",
                    {"urls": [core.canon_url(a.url[0])], "objective": a.objective or "", "max_chars": a.max_chars, "provider": a.provider},
                    payload,
                )
                return payload

            with mock.patch.dict(os.environ, {"MOYU_VAULT_ROOT": "", "MOYU_CORPUS_ROOT": corpus_dir, "XDG_CACHE_HOME": cache_home}, clear=False), \
                 mock.patch.dict(quick.CHANNEL_RUNNERS, fake_live), \
                 mock.patch.object(core, "secret", return_value=None), \
                 mock.patch.object(quick.web_op, "cmd_fetch", side_effect=fake_web_fetch):
                c1, out1, _ = _run_quick_main([
                    "--objective", "content-addressed memory",
                    "--queries", "content addressed memory",
                    "--sources", "web",
                    "--fetch-fulltext",
                    "--save-store", vault_a,
                    "--question-id", "Q1",
                ])
                c2, out2, _ = _run_quick_main([
                    "--objective", "content-addressed memory reuse",
                    "--queries", "content addressed memory",
                    "--sources", "web",
                    "--save-store", vault_b,
                    "--question-id", "Q3",
                ])

            self.assertEqual(c1, 0)
            self.assertEqual(c2, 0)
            self.assertEqual(out1["items"][0]["canon_id"], "arxiv:2606.26479")
            self.assertEqual(out2["items"][0]["canon_id"], "arxiv:2606.26479")

            ev_a = quick._read_jsonl(os.path.join(vault_a, "evidence.jsonl"))
            self.assertEqual(ev_a[0]["canon_id"], "arxiv:2606.26479")

            catalog_rows = core.load_corpus_catalog(corpus_dir)
            self.assertEqual(len(catalog_rows), 1)
            row = catalog_rows[0]
            self.assertEqual(row["canon_id"], "arxiv:2606.26479")
            self.assertTrue(row["has_fulltext"])
            self.assertEqual(sorted(row["vault_refs"]), ["vault-alpha#Q1", "vault-beta#Q3"])

            item_path = os.path.join(corpus_dir, "items", "arxiv__2606.26479.json")
            ft_path = os.path.join(corpus_dir, "fulltext", "arxiv__2606.26479.md")
            self.assertTrue(os.path.isfile(item_path))
            self.assertTrue(os.path.isfile(ft_path))
            with open(ft_path, encoding="utf-8") as f:
                self.assertIn("78%", f.read())


if __name__ == "__main__":
    unittest.main()
