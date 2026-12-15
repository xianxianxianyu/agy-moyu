#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
BIN_PATH="${MOYU_BIN:-$ROOT_DIR/packages/moyu-ball/src-tauri/target/release/moyu-desktop}"

if [[ ! -x "$BIN_PATH" ]]; then
  FOUND_BIN="$(find "$ROOT_DIR/packages/moyu-ball/src-tauri/target" -maxdepth 3 -type f -name moyu-desktop 2>/dev/null | head -n 1 || true)"
  if [[ -n "$FOUND_BIN" && -x "$FOUND_BIN" ]]; then
    BIN_PATH="$FOUND_BIN"
  else
    echo "ERROR: moyu-desktop binary not found at $BIN_PATH" >&2
    exit 1
  fi
fi

TMP_DIR="$(mktemp -d)"
MOCK_PID=""
cleanup() {
  if [[ -n "$MOCK_PID" ]]; then
    kill "$MOCK_PID" 2>/dev/null || true
    wait "$MOCK_PID" 2>/dev/null || true
  fi
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

python3 - <<'PY' "$TMP_DIR/mock-hub.log" &
import http.server
import sys

log_path = sys.argv[1]

class MockHubHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path.startswith("/event"):
            with open(log_path, "a", encoding="utf-8") as fh:
                fh.write(f"EVENT {self.path}\n")
            self.send_response(204)
            self.end_headers()
            return

        body = """<!doctype html>
<html data-mode="quick" data-shell="tauri" data-quick-stage="list" data-expand-dir="left" data-anchor-v="below">
<head>
  <meta charset="utf-8" />
  <title>moyu</title>
  <style>
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: transparent; font-family: sans-serif; }
    .quick-shell { width: 100%; height: 100%; display: flex; gap: 8px; padding: 12px; align-items: flex-start; justify-content: flex-start; }
    .quick-shell[data-expand-dir="left"] { flex-direction: row-reverse; }
    .quick-shell[data-expand-dir="right"] { flex-direction: row; }
    .quick-sidebar-card { width: 248px; height: 420px; flex: 0 0 248px; background: #ffffff; border-radius: 14px; display: flex; flex-direction: column; overflow: hidden; }
    .quick-shell[data-quick-stage="detail"] .quick-sidebar-card { height: calc(100vh - 24px); }
    .quick-detail-card { flex: 1 1 auto; width: auto; min-width: 0; height: calc(100vh - 24px); background: #f8fafc; border-radius: 14px; display: flex; flex-direction: column; overflow: hidden; }
    .quick-shell[data-quick-stage="list"] .quick-detail-card { display: none; }
    .mock-header { height: 48px; line-height: 48px; padding: 0 12px; font-weight: 600; border-bottom: 1px solid #e2e8f0; }
    .mock-detail-bar { height: 48px; display: flex; border-bottom: 1px solid #e2e8f0; flex-shrink: 0; }
    .mock-detail-bar button { flex: 1 1 50%; height: 100%; border: 0; font-size: 13px; font-weight: 600; cursor: pointer; }
    #mock-resize-btn { background: #e0f2fe; color: #075985; border-right: 1px solid #bae6fd; }
    #mock-move-btn { background: #ede9fe; color: #5b21b6; }
    #mock-playbook-item { height: 192px; width: 100%; border: 0; background: #eef2ff; color: #1e293b; font-size: 14px; cursor: pointer; }
    #mock-bridge-close { height: 150px; width: 100%; border: 0; background: #fee2e2; color: #991b1b; font-size: 13px; cursor: pointer; }
    #mock-flow-node { flex: 1 1 auto; width: 100%; border: 0; background: #ecfdf5; color: #065f46; font-size: 15px; font-weight: 600; cursor: pointer; }
  </style>
</head>
<body>
  <div id="quick-shell" class="quick-shell" data-quick-stage="list" data-expand-dir="left" data-anchor-v="below">
    <aside id="quick-sidebar-card" class="quick-sidebar-card">
      <div class="mock-header">Playbooks</div>
      <button id="mock-playbook-item" type="button">轻量联网速查</button>
      <button id="mock-bridge-close" type="button">Bridge Close</button>
    </aside>
    <section id="quick-detail-card" class="quick-detail-card">
      <div class="mock-detail-bar">
        <button id="mock-resize-btn" type="button">Resize 960x620</button>
        <button id="mock-move-btn" type="button">Move (-20, -16)</button>
      </div>
      <button id="mock-flow-node" type="button">Step 1 · Copy Node Prompt</button>
    </section>
  </div>
  <script>
    (function () {
      const shell = document.getElementById('quick-shell');
      const root = document.documentElement;
      const report = (q) => fetch('/event?' + q, { keepalive: true }).catch(() => {});
      const rawTauriInvoke = window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke;
      const invoke = (cmd, args) => {
        const fn = (window.__MOYU_QUICK_BRIDGE__ && window.__MOYU_QUICK_BRIDGE__.invoke) || rawTauriInvoke;
        return typeof fn === 'function' ? Promise.resolve(fn(cmd, args)).catch(() => null) : Promise.resolve(null);
      };

      function applyLayout(payload) {
        if (!payload || typeof payload !== 'object') return;
        const dir = payload.expandDir === 'right' ? 'right' : 'left';
        const anchorV = payload.anchorV === 'above' ? 'above' : 'below';
        const stage = payload.stage === 'detail' ? 'detail' : 'list';
        root.setAttribute('data-expand-dir', dir);
        root.setAttribute('data-anchor-v', anchorV);
        root.setAttribute('data-quick-stage', stage);
        shell.setAttribute('data-expand-dir', dir);
        shell.setAttribute('data-anchor-v', anchorV);
        shell.setAttribute('data-quick-stage', stage);
        report('step=layout&stage=' + encodeURIComponent(stage) + '&dir=' + encodeURIComponent(dir));
      }

      function resetToList() {
        root.setAttribute('data-quick-stage', 'list');
        shell.setAttribute('data-quick-stage', 'list');
      }

      if (window.__TAURI__ && window.__TAURI__.event && window.__TAURI__.event.listen) {
        window.__TAURI__.event.listen('ball:quick-layout', (ev) => applyLayout(ev && ev.payload)).catch(() => {});
        window.__TAURI__.event.listen('ball:quick-reset', resetToList).catch(() => {});
      }
      window.addEventListener('moyu:quick-layout', (ev) => applyLayout(ev && ev.detail));
      window.addEventListener('moyu:quick-reset', resetToList);

      document.getElementById('mock-playbook-item').addEventListener('click', () => {
        root.setAttribute('data-quick-stage', 'detail');
        shell.setAttribute('data-quick-stage', 'detail');
        invoke('ball_set_quick_stage', { stage: 'detail' }).then((layout) => {
          const nativeOk = layout && layout.stage === 'detail' ? 1 : 0;
          if (layout) applyLayout(layout);
          report('step=stage2&native_ok=' + nativeOk);
        });
      });

      document.getElementById('mock-resize-btn').addEventListener('click', () => {
        invoke('ball_resize_quick_window', { width: 960, height: 620, anchorRight: true }).then(() => {
          report('step=resize_clicked');
        });
      });

      document.getElementById('mock-move-btn').addEventListener('click', () => {
        invoke('ball_move_quick_window', { dx: -20, dy: -16 }).then(() => {
          report('step=move_clicked');
        });
      });

      document.getElementById('mock-flow-node').addEventListener('click', () => {
        report('step=node_clicked');
        setTimeout(() => {
          invoke('ball_notify_copied', {
            text: 'mock prompt',
            playbookId: 'quick-research',
            nodeId: 'step-1',
            pinned: false
          });
        }, 220);
      });

      document.getElementById('mock-bridge-close').addEventListener('click', () => {
        report('step=bridge_close_clicked');
        if (window.__MOYU_QUICK_BRIDGE__ && typeof window.__MOYU_QUICK_BRIDGE__.send === 'function') {
          window.__MOYU_QUICK_BRIDGE__.send('ball_hide_quick', {});
        } else {
          invoke('ball_hide_quick');
        }
      });

      invoke('ball_get_quick_layout').then((layout) => {
        if (layout) applyLayout(layout);
        report('step=ready&has_tauri=' + (typeof rawTauriInvoke === 'function' ? 1 : 0));
      });
    })();
  </script>
</body>
</html>""".encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        with open(log_path, "a", encoding="utf-8") as fh:
            fh.write(f"{self.address_string()} - {fmt % args}\n")

server = http.server.ThreadingHTTPServer(("127.0.0.1", 3847), MockHubHandler)
server.serve_forever()
PY
MOCK_PID=$!

python3 - <<'PY'
import time
import urllib.request

for _ in range(40):
    try:
        with urllib.request.urlopen("http://127.0.0.1:3847/studio/pstack/?mode=quick", timeout=1) as resp:
            if resp.status == 200:
                break
    except Exception:
        time.sleep(0.1)
else:
    raise SystemExit("Mock hub failed to start on 127.0.0.1:3847")
PY

dbus-run-session -- xvfb-run -a -s "-screen 0 1440x900x24" bash -s "$BIN_PATH" "$TMP_DIR" <<'INNER'
set -euo pipefail

BIN_PATH="$1"
TMP_DIR="$2"
export MOYU_HOME="$TMP_DIR/moyu-home"
export MOYU_BALL_HUB_URL="http://127.0.0.1:3847"
export MOYU_BALL_AUTO_UPDATE=0
export WEBKIT_DISABLE_DMABUF_RENDERER=1
export LIBGL_ALWAYS_SOFTWARE=1
mkdir -p "$MOYU_HOME"

openbox --sm-disable >"$TMP_DIR/openbox.log" 2>&1 &
OPENBOX_PID=$!

for _ in $(seq 1 50); do
  if xprop -root _NET_SUPPORTING_WM_CHECK 2>/dev/null | grep -q "window id # 0x"; then
    break
  fi
  sleep 0.1
done

"$BIN_PATH" >"$TMP_DIR/moyu.log" 2>&1 &
APP_PID=$!

cleanup_inner() {
  kill "$APP_PID" 2>/dev/null || true
  kill "$OPENBOX_PID" 2>/dev/null || true
}
trap cleanup_inner EXIT

python3 - <<'PY' "$TMP_DIR"
import ctypes
import os
import re
import subprocess
import sys
import time

tmp_dir = sys.argv[1]

def run(cmd, check=False):
    return subprocess.run(cmd, text=True, capture_output=True, check=check)

def get_wininfo(wid):
    res = run(["xwininfo", "-id", wid])
    if res.returncode != 0:
        return None
    out = res.stdout
    def parse_int(pattern):
        m = re.search(pattern, out)
        return int(m.group(1)) if m else None
    m_state = re.search(r"Map State:\s*(\S+)", out)
    return {
        "wid": wid,
        "x": parse_int(r"Absolute upper-left X:\s*(-?\d+)"),
        "y": parse_int(r"Absolute upper-left Y:\s*(-?\d+)"),
        "w": parse_int(r"Width:\s*(\d+)"),
        "h": parse_int(r"Height:\s*(\d+)"),
        "map_state": m_state.group(1) if m_state else "",
        "raw": out,
    }

def get_xprop(wid):
    return run(["xprop", "-id", wid]).stdout

def compact_xprop(raw):
    out = []
    skip_icon = False
    for line in raw.splitlines():
        if line.startswith("_NET_WM_ICON"):
            out.append("_NET_WM_ICON(CARDINAL) = <omitted>")
            skip_icon = True
            continue
        if skip_icon:
            if line.startswith("\t") or not line.strip():
                continue
            skip_icon = False
        out.append(line)
    return "\n".join(out)

def find_moyu_windows():
    res = run(["xdotool", "search", "--onlyvisible", "--name", "^moyu$"])
    wids = [line.strip() for line in res.stdout.splitlines() if line.strip()]
    infos = []
    for raw_id in wids:
        hex_id = hex(int(raw_id))
        info = get_wininfo(hex_id)
        if info and info["map_state"] == "IsViewable":
            infos.append(info)
    return infos

def query_x11_stacking_top_level(target_wids):
    libx11 = ctypes.CDLL("libX11.so.6")
    libx11.XOpenDisplay.argtypes = [ctypes.c_char_p]
    libx11.XOpenDisplay.restype = ctypes.c_void_p
    libx11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
    libx11.XDefaultRootWindow.restype = ctypes.c_ulong
    libx11.XQueryTree.argtypes = [
        ctypes.c_void_p,
        ctypes.c_ulong,
        ctypes.POINTER(ctypes.c_ulong),
        ctypes.POINTER(ctypes.c_ulong),
        ctypes.POINTER(ctypes.POINTER(ctypes.c_ulong)),
        ctypes.POINTER(ctypes.c_uint),
    ]
    libx11.XQueryTree.restype = ctypes.c_int
    libx11.XFree.argtypes = [ctypes.c_void_p]
    libx11.XFree.restype = ctypes.c_int
    libx11.XCloseDisplay.argtypes = [ctypes.c_void_p]
    libx11.XCloseDisplay.restype = ctypes.c_int

    dpy = libx11.XOpenDisplay(None)
    if not dpy:
        raise RuntimeError("XOpenDisplay returned NULL")
    try:
        root = libx11.XDefaultRootWindow(dpy)
        root_ret = ctypes.c_ulong()
        parent_ret = ctypes.c_ulong()
        children_ptr = ctypes.POINTER(ctypes.c_ulong)()
        nchildren = ctypes.c_uint()
        ok = libx11.XQueryTree(
            dpy,
            root,
            ctypes.byref(root_ret),
            ctypes.byref(parent_ret),
            ctypes.byref(children_ptr),
            ctypes.byref(nchildren),
        )
        if not ok:
            raise RuntimeError("XQueryTree(root) failed")
        root_children = [int(children_ptr[i]) for i in range(nchildren.value)]
        if children_ptr:
            libx11.XFree(children_ptr)

        def top_ancestor(wid_int):
            cur = wid_int
            for _ in range(32):
                r_ret = ctypes.c_ulong()
                p_ret = ctypes.c_ulong()
                c_ptr = ctypes.POINTER(ctypes.c_ulong)()
                n_ch = ctypes.c_uint()
                if not libx11.XQueryTree(
                    dpy,
                    cur,
                    ctypes.byref(r_ret),
                    ctypes.byref(p_ret),
                    ctypes.byref(c_ptr),
                    ctypes.byref(n_ch),
                ):
                    break
                if c_ptr:
                    libx11.XFree(c_ptr)
                if p_ret.value == 0 or p_ret.value == root:
                    break
                cur = int(p_ret.value)
            return cur

        return root_children, {w: top_ancestor(w) for w in target_wids}
    finally:
        libx11.XCloseDisplay(dpy)

def list_root_children_xwininfo():
    children_out = run(["xwininfo", "-root", "-children"]).stdout
    root_children = []
    in_children = False
    for line in children_out.splitlines():
        if re.search(r"\bchildren:", line):
            in_children = True
            continue
        if in_children:
            m = re.match(r"^\s*(0x[0-9a-fA-F]+)\b", line)
            if m:
                root_children.append(int(m.group(1), 16))
    return root_children

# 1. Wait for 58x58 orb window to map
ball_info = None
for _ in range(80):
    for info in find_moyu_windows():
        if info["w"] == 58 and info["h"] == 58:
            ball_info = info
            break
    if ball_info:
        break
    time.sleep(0.25)

if not ball_info:
    print("moyu.log:\n" + open(os.path.join(tmp_dir, "moyu.log")).read())
    raise SystemExit("FAIL: moyu 58x58 orb window did not map")

ball_wid = ball_info["wid"]
ball_prop = get_xprop(ball_wid)
print("=== BALL XWININFO ===")
print(ball_info["raw"].strip())
print("=== BALL XPROP ===")
print(compact_xprop(ball_prop))

assert "_NET_WM_WINDOW_TYPE_DOCK" in ball_prop, f"Missing _NET_WM_WINDOW_TYPE_DOCK on {ball_wid}"
assert "_NET_WM_STATE_ABOVE" in ball_prop, f"Missing _NET_WM_STATE_ABOVE on {ball_wid}"
assert (
    "_NET_WM_STATE_STICKY" in ball_prop
    or "_NET_WM_DESKTOP(CARDINAL) = 4294967295" in ball_prop
), f"Missing EWMH sticky/all-desktops property on {ball_wid}"
assert "Client accepts input or input focus: False" in ball_prop, (
    f"Expected non-focusing orb window on {ball_wid}"
)

# Let WebKitGTK finish wiring ball.html event listeners before click assertions
time.sleep(1.5)

# 2. Spawn overlapping normal X11 client window, focus/click it, verify orb survives on top
bx, by = ball_info["x"], ball_info["y"]
other_x = max(0, bx - 300)
other_y = max(0, by - 120)
other_proc = subprocess.Popen(
    ["xlogo", "-geometry", f"400x400+{other_x}+{other_y}", "-title", "OtherApp"],
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
)

try:
    other_wid = None
    for _ in range(40):
        res = run(["xdotool", "search", "--onlyvisible", "--name", "^OtherApp$"])
        lines = [line.strip() for line in res.stdout.splitlines() if line.strip()]
        if lines:
            other_wid = hex(int(lines[0]))
            break
        time.sleep(0.15)
    assert other_wid, "FAIL: OtherApp window failed to appear"

    run(["xdotool", "windowactivate", str(int(other_wid, 16))], check=True)
    run(["xdotool", "mousemove", "--sync", str(other_x + 40), str(other_y + 40), "click", "1"], check=True)
    time.sleep(0.6)

    ball_after_focus = get_wininfo(ball_wid)
    assert ball_after_focus and ball_after_focus["map_state"] == "IsViewable", (
        f"FAIL: orb disappeared after focusing OtherApp: {ball_after_focus}"
    )

    ball_int = int(ball_wid, 16)
    other_int = int(other_wid, 16)
    stacking_raw = run(["xprop", "-root", "_NET_CLIENT_LIST_STACKING"]).stdout
    stacking_ids = [int(w, 16) for w in re.findall(r"0x[0-9a-fA-F]+", stacking_raw)]
    print("=== _NET_CLIENT_LIST_STACKING ===")
    print(stacking_raw.strip())
    if ball_int in stacking_ids and other_int in stacking_ids:
        ball_idx = stacking_ids.index(ball_int)
        other_idx = stacking_ids.index(other_int)
        assert ball_idx > other_idx, (
            f"FAIL: orb ({ball_wid}@{ball_idx}) is below OtherApp ({other_wid}@{other_idx}) in _NET_CLIENT_LIST_STACKING"
        )
    else:
        root_children_bt, ancestors = query_x11_stacking_top_level([ball_int, other_int])
        ball_top = ancestors[ball_int]
        other_top = ancestors[other_int]
        print(f"XQueryTree (bottom-to-top): {[hex(w) for w in root_children_bt]}")
        print(f"Top-level ancestors: ball={hex(ball_top)}, other={hex(other_top)}")
        assert ball_top in root_children_bt and other_top in root_children_bt
        assert root_children_bt.index(ball_top) > root_children_bt.index(other_top), (
            f"FAIL: orb ({hex(ball_top)}) is below OtherApp ({hex(other_top)}) in XQueryTree bottom-to-top stacking"
        )

    # 3. Single-click center of orb -> quick (272x444) opens right next to orb
    quick_info = None
    click_x = bx + 29
    click_y = by + 29
    for attempt in range(2):
        run(["xdotool", "mousemove", "--sync", str(click_x), str(click_y), "click", "1"], check=True)
        for _ in range(20):
            for info in find_moyu_windows():
                if info["w"] == 272 and info["h"] == 444:
                    quick_info = info
                    break
            if quick_info:
                break
            time.sleep(0.2)
        if quick_info:
            break

    if not quick_info:
        print("moyu.log:\n" + open(os.path.join(tmp_dir, "moyu.log")).read())
        raise SystemExit("FAIL: quick (272x444) did not map after clicking orb")

    # Wait past Linux 360ms blur-suppression & 24ms WM settle timer to prove quick stays open & anchored
    time.sleep(0.6)
    quick_settled = get_wininfo(quick_info["wid"])
    assert quick_settled and quick_settled["map_state"] == "IsViewable", (
        f"FAIL: quick auto-hid prematurely after opening: {quick_settled}"
    )
    quick_prop = get_xprop(quick_info["wid"])
    print("=== QUICK XWININFO ===")
    print(quick_settled["raw"].strip())
    print("=== QUICK XPROP ===")
    print(compact_xprop(quick_prop))

    qx, qy, qw, qh = quick_settled["x"], quick_settled["y"], quick_settled["w"], quick_settled["h"]
    assert qw == 272 and qh == 444, f"Unexpected quick size: {qw}x{qh}"
    stage1_x, stage1_y = qx, qy
    stage1_right = stage1_x + qw

    screen_center_x = (1440 - 272) // 2
    assert abs(qx - screen_center_x) > 200, (
        f"FAIL: quick appears screen-centered at x={qx} (center={screen_center_x})"
    )

    v_dist = min(
        abs((qy + 12) - (by + 48)),
        abs((by + 10) - (qy + qh - 12)),
        abs(qy - (by + 48)),
        abs(by - (qy + qh)),
    )
    h_dist = min(
        abs((qx + qw - 12) - (bx + 48)),
        abs((qx + 12) - (bx + 10)),
    )
    print(f"Verified adjacency metrics: ball=({bx},{by}) quick=({qx},{qy},{qw}x{qh}) v_dist={v_dist}px h_dist={h_dist}px")
    assert v_dist <= 30, f"FAIL: quick vertical distance from orb too large: {v_dist}px"
    assert h_dist <= 30, f"FAIL: quick horizontal alignment with orb too large: {h_dist}px"

    mock_log_path = os.path.join(tmp_dir, "mock-hub.log")
    def read_mock_log():
        if not os.path.exists(mock_log_path):
            return ""
        return open(mock_log_path, encoding="utf-8", errors="replace").read()

    for _ in range(30):
        if "step=ready" in read_mock_log():
            break
        time.sleep(0.1)
    assert "step=ready" in read_mock_log(), f"FAIL: mock quick page did not become ready:\n{read_mock_log()}"

    # 4. Click Playbook item inside Stage 1 -> expands leftward to Stage 2 (880x564) with stationary right edge
    run(["xdotool", "mousemove", "--sync", str(stage1_x + 136), str(stage1_y + 180), "click", "1"], check=True)
    time.sleep(0.55)

    quick_stage2 = get_wininfo(quick_info["wid"])
    assert quick_stage2 and quick_stage2["map_state"] == "IsViewable", (
        f"FAIL: quick auto-hid during Stage 1 -> Stage 2 expansion: {quick_stage2}"
    )
    quick_stage2_prop = get_xprop(quick_info["wid"])
    print("=== QUICK STAGE 2 XWININFO ===")
    print(quick_stage2["raw"].strip())
    print("=== QUICK STAGE 2 XPROP ===")
    print(compact_xprop(quick_stage2_prop))

    stage2_x, stage2_y, stage2_w, stage2_h = (
        quick_stage2["x"],
        quick_stage2["y"],
        quick_stage2["w"],
        quick_stage2["h"],
    )
    assert stage2_w == 880 and stage2_h == 564, (
        f"FAIL: expected Stage 2 size 880x564, got {stage2_w}x{stage2_h}"
    )
    stage2_right = stage2_x + stage2_w
    assert stage2_x >= 0, f"FAIL: Stage 2 clipped off left edge: x={stage2_x}"
    assert abs(stage2_right - stage1_right) <= 4, (
        f"FAIL: Stage 2 right edge drifted on leftward expansion: stage1_right={stage1_right}, stage2_right={stage2_right}"
    )
    assert "880 by 564" in quick_stage2_prop, (
        f"FAIL: WM_NORMAL_HINTS did not update to 880 by 564:\n{compact_xprop(quick_stage2_prop)}"
    )
    assert "step=stage2&native_ok=1" in read_mock_log(), (
        f"FAIL: ball_set_quick_stage did not resolve Stage 2 layout over native Tauri IPC:\n{read_mock_log()}"
    )

    # 4b. Resize Stage 2 to 960x620 keeping right edge anchored
    run(["xdotool", "mousemove", "--sync", str(stage2_x + 120), str(stage2_y + 36), "click", "1"], check=True)
    time.sleep(0.45)

    quick_resized = get_wininfo(quick_info["wid"])
    assert quick_resized and quick_resized["map_state"] == "IsViewable", (
        f"FAIL: quick auto-hid during Stage 2 resize: {quick_resized}"
    )
    quick_resized_prop = get_xprop(quick_info["wid"])
    rx, ry, rw, rh = (
        quick_resized["x"],
        quick_resized["y"],
        quick_resized["w"],
        quick_resized["h"],
    )
    assert rw == 960 and rh == 620, (
        f"FAIL: expected resized Stage 2 size 960x620, got {rw}x{rh}"
    )
    assert "960 by 620" in quick_resized_prop, (
        f"FAIL: WM_NORMAL_HINTS did not update to 960 by 620:\n{compact_xprop(quick_resized_prop)}"
    )
    assert abs((rx + rw) - stage1_right) <= 4, (
        f"FAIL: Stage 2 right edge drifted on resize: stage1_right={stage1_right}, resized_right={rx + rw}"
    )
    assert "step=resize_clicked" in read_mock_log(), (
        f"FAIL: resize click did not execute:\n{read_mock_log()}"
    )

    # 4c. Move resized Stage 2 by (-20, -16) while remaining visible & sized 960x620
    run(["xdotool", "mousemove", "--sync", str(rx + 460), str(ry + 36), "click", "1"], check=True)
    time.sleep(0.4)

    quick_moved = get_wininfo(quick_info["wid"])
    assert quick_moved and quick_moved["map_state"] == "IsViewable", (
        f"FAIL: quick auto-hid during Stage 2 move: {quick_moved}"
    )
    mx, my, mw, mh = quick_moved["x"], quick_moved["y"], quick_moved["w"], quick_moved["h"]
    assert mw == 960 and mh == 620, f"FAIL: Stage 2 size changed during move: {mw}x{mh}"
    assert abs(mx - (rx - 20)) <= 4 and abs(my - (ry - 16)) <= 4, (
        f"FAIL: Stage 2 did not move by (-20, -16): before=({rx},{ry}), after=({mx},{my})"
    )
    assert "step=move_clicked" in read_mock_log(), (
        f"FAIL: move click did not execute:\n{read_mock_log()}"
    )

    # 5. Click Flowchart node in moved/resized Stage 2 panel -> copies & collapses quick while orb stays visible/on-top
    node_click_x = mx + 200
    node_click_y = my + 240
    assert node_click_x < stage1_x, (
        f"FAIL: node click x={node_click_x} is not inside expanded leftward Stage 2 area (< {stage1_x})"
    )
    run(["xdotool", "mousemove", "--sync", str(node_click_x), str(node_click_y), "click", "1"], check=True)

    collapsed = False
    for _ in range(25):
        st = get_wininfo(quick_info["wid"])
        if not st or st["map_state"] != "IsViewable":
            collapsed = True
            break
        time.sleep(0.1)
    assert collapsed, f"FAIL: quick did not hide after Stage 2 node click: {get_wininfo(quick_info['wid'])}"
    assert "step=node_clicked" in read_mock_log(), (
        f"FAIL: expanded Stage 2 WebKitGTK viewport missed click at ({node_click_x},{node_click_y}):\n{read_mock_log()}"
    )

    ball_after_copy = get_wininfo(ball_wid)
    assert ball_after_copy and ball_after_copy["map_state"] == "IsViewable", (
        f"FAIL: orb disappeared after Stage 2 copy collapse: {ball_after_copy}"
    )

    # 6. Re-open Stage 1 (proving 960x620 -> 272x444 shrink) and verify origin-agnostic title bridge close
    time.sleep(0.4)
    reopened = None
    run(["xdotool", "mousemove", "--sync", str(click_x), str(click_y), "click", "1"], check=True)
    for _ in range(25):
        st = get_wininfo(quick_info["wid"])
        if st and st["map_state"] == "IsViewable":
            reopened = st
            break
        time.sleep(0.1)
    assert reopened, "FAIL: quick did not reopen after Stage 2 collapse"
    time.sleep(0.45)
    reopened = get_wininfo(quick_info["wid"])
    assert reopened and reopened["map_state"] == "IsViewable", f"FAIL: reopened quick auto-hid: {reopened}"
    assert reopened["w"] == 272 and reopened["h"] == 444, (
        f"FAIL: quick did not shrink back to Stage 1 272x444: {reopened['w']}x{reopened['h']}"
    )

    run(["xdotool", "mousemove", "--sync", str(reopened["x"] + 136), str(reopened["y"] + 330), "click", "1"], check=True)
    bridge_closed = False
    for _ in range(25):
        st = get_wininfo(quick_info["wid"])
        if not st or st["map_state"] != "IsViewable":
            bridge_closed = True
            break
        time.sleep(0.1)
    assert bridge_closed, f"FAIL: origin-agnostic bridge failed to close quick: {get_wininfo(quick_info['wid'])}"
    assert "step=bridge_close_clicked" in read_mock_log(), (
        f"FAIL: bridge close button did not receive click:\n{read_mock_log()}"
    )

    # 7. Re-open quick, blur via OtherApp click, verify quick hides & orb stays visible, then check right-click menu anchor
    time.sleep(0.4)
    run(["xdotool", "mousemove", "--sync", str(click_x), str(click_y), "click", "1"], check=True)
    for _ in range(25):
        st = get_wininfo(quick_info["wid"])
        if st and st["map_state"] == "IsViewable":
            break
        time.sleep(0.1)
    time.sleep(0.5)
    run(["xdotool", "mousemove", "--sync", str(other_x + 40), str(other_y + 40), "click", "1"], check=True)
    time.sleep(0.4)
    blur_state = get_wininfo(quick_info["wid"])
    assert not blur_state or blur_state["map_state"] != "IsViewable", (
        f"FAIL: quick failed to auto-hide on OtherApp blur: {blur_state}"
    )
    ball_after_blur = get_wininfo(ball_wid)
    assert ball_after_blur and ball_after_blur["map_state"] == "IsViewable", (
        f"FAIL: orb disappeared after clicking OtherApp to dismiss quick: {ball_after_blur}"
    )

    before_tree = set(list_root_children_xwininfo())
    run(["xdotool", "mousemove", "--sync", str(click_x), str(click_y), "click", "3"], check=True)
    time.sleep(0.4)
    after_children = list_root_children_xwininfo()
    new_windows = [hex(w) for w in after_children if w not in before_tree]
    for nw in new_windows:
        ninfo = get_wininfo(nw)
        if ninfo and ninfo["map_state"] == "IsViewable" and ninfo["w"] >= 100 and ninfo["h"] >= 60:
            print(f"Context menu window: {nw} at ({ninfo['x']},{ninfo['y']}) size={ninfo['w']}x{ninfo['h']}")
            assert not (ninfo["x"] == 0 and ninfo["y"] == 0), "FAIL: context menu anchored at (0,0)"
            assert abs((ninfo["x"] + ninfo["w"] / 2) - (bx + 29)) < 350
            assert abs(ninfo["y"] - by) < 350

    print(
        f"Verified Stage 1 -> Stage 2 expansion: "
        f"stage1=({stage1_x},{stage1_y},272x444,right={stage1_right}) -> "
        f"stage2=({stage2_x},{stage2_y},{stage2_w}x{stage2_h},right={stage2_right})"
    )
    print("PASS: All Linux X11 WM orb stacking, focus survival, Stage 1->2 expansion, and quick collapse checks succeeded.")
except AssertionError:
    moyu_log = os.path.join(tmp_dir, "moyu.log")
    if os.path.exists(moyu_log):
        print("moyu.log:\n" + open(moyu_log, encoding="utf-8", errors="replace").read())
    mock_log = os.path.join(tmp_dir, "mock-hub.log")
    if os.path.exists(mock_log):
        print("mock-hub.log:\n" + open(mock_log, encoding="utf-8", errors="replace").read())
    raise
finally:
    other_proc.terminate()
    try:
        other_proc.wait(timeout=3)
    except Exception:
        other_proc.kill()
PY
INNER
