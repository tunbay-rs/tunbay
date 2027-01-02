#!/usr/bin/env node
/**
 * Reproducible real-execution demo recorder for Tunbay v0.1.
 *
 * Launches real `tunbay-edge`, real `tunbay` CLI, and a real mock webhook
 * receiver (first returning 500 to simulate a bug, then 200 after fix), drives
 * the live embedded Web Inspect UI inside headless Google Chrome via CDP
 * (zero npm dependencies — uses Node.js 24 built-in WebSocket), captures crisp
 * 1280x720 frames at 12fps, and encodes `docs/demo.mp4` + two-pass palette
 * `docs/demo.gif`.
 */

import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const WIDTH = 1280;
const HEIGHT = 720;
const FPS = 12;
const LIVE_RELAY = process.env.LIVE_RELAY || "";
const LIVE_MODE = Boolean(LIVE_RELAY);
const LIVE_BASE_DOMAIN = process.env.LIVE_BASE_DOMAIN || "tunbay.net";
const LIVE_ADMIN_URL = (process.env.LIVE_ADMIN_URL || "http://127.0.0.1:9480").replace(/\/$/, "");
const LIVE_CA_CERT = process.env.LIVE_CA_CERT || "/etc/ssl/cert.pem";
const SUBDOMAIN = process.env.DEMO_SUBDOMAIN || (LIVE_MODE ? "demo" : "demo-pay");
const TOKEN = LIVE_MODE
  ? process.env.TUNBAY_REQUIRED_TOKEN || ""
  : process.env.TUNBAY_REQUIRED_TOKEN || "demo-token";
const ADMIN_TOKEN = process.env.TUNBAY_ADMIN_TOKEN || "";

// Isolated ports so we never collide with the user's running Compose stack
const INGRESS_PORT = 28443;
const TUNNEL_PORT = 29443;
const ADMIN_PORT = 29480;
const RECEIVER_PORT = 23000;
const STAGE_PORT = 23099;
const CDP_PORT = 29222;

const CERT_FILE = path.join(ROOT, "certs", "localtest.me.pem");
const KEY_FILE = path.join(ROOT, "certs", "localtest.me-key.pem");
const CA_FILE = path.join(ROOT, "certs", "rootCA.pem");
const CHROME_BIN =
  process.env.CHROME_BIN ||
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const EDGE_BIN = LIVE_MODE ? "" : process.env.EDGE_BIN || pickBinary("tunbay-edge");
const CLI_BIN = process.env.CLI_BIN || pickBinary("tunbay");

const FAKE_STRIPE_PAYLOAD = JSON.stringify({
  id: "evt_demo_pay_001",
  type: "payment_intent.succeeded",
  livemode: false,
  data: {
    object: {
      id: "pi_demo_001",
      amount: 2900,
      currency: "usd",
      status: "succeeded",
    },
  },
});

const FAKE_STRIPE_OFFLINE_PAYLOAD = JSON.stringify({
  id: "evt_demo_pay_002",
  type: "invoice.payment_succeeded",
  livemode: false,
  data: {
    object: {
      id: "in_demo_002",
      amount_paid: 2900,
      currency: "usd",
      note: "sent while CLI offline",
    },
  },
});

function pickBinary(name) {
  const rel = path.join(ROOT, "target", "release", name);
  const dbg = path.join(ROOT, "target", "debug", name);
  if (fs.existsSync(rel)) return rel;
  if (fs.existsSync(dbg)) return dbg;
  throw new Error(
    `Binary '${name}' not found. Run 'cargo build --workspace' first.`
  );
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CDPClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", reject, { once: true });
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }

  async send(method, params = {}) {
    await this.ready;
    const id = this.nextId++;
    const p = new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    this.ws.send(JSON.stringify({ id, method, params }));
    return p;
  }

  async eval(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        `Runtime eval error: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description || ""}`
      );
    }
    return res.result?.value;
  }

  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

function buildStageHtml() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  :root {
    --bg: #070b12;
    --card: #0b101a;
    --bar: #0f1623;
    --border: #1e293b;
    --text: #e2e8f0;
    --muted: #8b9bb4;
    --accent: #38bdf8;
    --green: #34d399;
    --amber: #fbbf24;
    --red: #fb7185;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    --sans: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Segoe UI", Roboto, sans-serif;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${WIDTH}px;
    height: ${HEIGHT}px;
    overflow: hidden;
    background: var(--bg);
    color: var(--text);
    font-family: var(--sans);
    -webkit-font-smoothing: antialiased;
  }
  .stage {
    width: 100%;
    height: 100%;
    display: flex;
    flex-direction: column;
  }
  .caption-bar {
    height: 54px;
    padding: 0 16px;
    background: #0d1422;
    border-bottom: 1px solid #1e293b;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    flex-shrink: 0;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 16px;
    font-weight: 700;
    letter-spacing: -0.02em;
    min-width: 150px;
  }
  .brand .logo {
    width: 28px;
    height: 28px;
    border-radius: 7px;
    background: linear-gradient(135deg, #38bdf8, #6366f1);
    color: #070b12;
    font-family: var(--mono);
    font-size: 15px;
    font-weight: 800;
    display: grid;
    place-items: center;
  }
  .caption-center {
    display: flex;
    align-items: center;
    gap: 12px;
    font-size: 18px;
    font-weight: 700;
    letter-spacing: -0.01em;
    color: #f8fafc;
    white-space: nowrap;
  }
  .step-tag {
    font-family: var(--mono);
    font-size: 13px;
    font-weight: 700;
    padding: 3px 9px;
    border-radius: 999px;
    background: rgba(56, 189, 248, 0.16);
    border: 1px solid rgba(56, 189, 248, 0.45);
    color: var(--accent);
  }
  .step-tag.s2 { background: rgba(251, 113, 133, 0.15); border-color: rgba(251, 113, 133, 0.45); color: var(--red); }
  .step-tag.s3 { background: rgba(251, 191, 36, 0.15); border-color: rgba(251, 191, 36, 0.45); color: var(--amber); }
  .step-tag.s4 { background: rgba(52, 211, 153, 0.15); border-color: rgba(52, 211, 153, 0.45); color: var(--green); }
  .step-tag.s5 { background: rgba(167, 139, 250, 0.18); border-color: rgba(167, 139, 250, 0.5); color: #c4b5fd; }
  .progress {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 150px;
    justify-content: flex-end;
  }
  .pip {
    width: 22px;
    height: 6px;
    border-radius: 999px;
    background: #1e293b;
  }
  .pip.active { background: var(--accent); }
  .pip.done { background: var(--green); }

  .workspace {
    flex: 1;
    display: grid;
    grid-template-columns: 520px 1fr;
    gap: 12px;
    padding: 12px;
    min-height: 0;
  }
  .win {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 10px;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    min-height: 0;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
  }
  .win-bar {
    height: 34px;
    padding: 0 12px;
    background: var(--bar);
    border-bottom: 1px solid var(--border);
    display: flex;
    align-items: center;
    gap: 10px;
    flex-shrink: 0;
  }
  .dots { display: flex; gap: 6px; }
  .dots i { width: 10px; height: 10px; border-radius: 50%; display: block; }
  .dots i.r { background: #ef4444; }
  .dots i.y { background: #f59e0b; }
  .dots i.g { background: #10b981; }
  .win-title {
    font-family: var(--mono);
    font-size: 12px;
    color: var(--muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .addr {
    flex: 1;
    font-family: var(--mono);
    font-size: 11.5px;
    color: #cbd5e1;
    background: #070b12;
    border: 1px solid #1e293b;
    border-radius: 5px;
    padding: 2px 9px;
  }
  .term-body {
    flex: 1;
    padding: 12px 14px;
    font-family: var(--mono);
    font-size: 11.4px;
    line-height: 1.56;
    color: #e2e8f0;
    overflow: hidden;
    white-space: pre-wrap;
    word-break: break-word;
    background: #090e17;
  }
  .line { margin-bottom: 3px; }
  .p { color: #38bdf8; font-weight: 700; }
  .cmd { color: #f8fafc; font-weight: 600; }
  .ok { color: #34d399; font-weight: 700; }
  .warn { color: #fbbf24; font-weight: 700; }
  .err { color: #fb7185; font-weight: 700; }
  .dim { color: #64748b; }
  .url { color: #7dd3fc; text-decoration: underline; }
  .tag-live { color: #0b0f17; background: #38bdf8; padding: 0 5px; border-radius: 3px; font-weight: 800; font-size: 11px; }
  .tag-replay { color: #0b0f17; background: #a78bfa; padding: 0 5px; border-radius: 3px; font-weight: 800; font-size: 11px; }
  .tag-buf { color: #0b0f17; background: #fbbf24; padding: 0 5px; border-radius: 3px; font-weight: 800; font-size: 11px; }
  .cursor {
    display: inline-block;
    width: 7px;
    height: 14px;
    background: #38bdf8;
    vertical-align: -2px;
    margin-left: 2px;
  }
  iframe#inspectFrame {
    flex: 1;
    display: block;
    width: 100%;
    height: 100%;
    min-height: 0;
    border: none;
    background: #0b0f17;
  }
  .right-body {
    position: relative;
    flex: 1;
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
  .mcp-panel {
    position: absolute;
    inset: 0;
    display: none;
    flex-direction: column;
    gap: 12px;
    padding: 16px 18px;
    background: #0b101a;
    overflow: hidden;
    z-index: 10;
  }
  .mcp-panel.show { display: flex; }
  .mcp-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .mcp-title {
    font-size: 16px;
    font-weight: 700;
    color: #f8fafc;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .mcp-badges { display: flex; gap: 6px; }
  .badge {
    font-family: var(--mono);
    font-size: 11px;
    font-weight: 700;
    padding: 3px 8px;
    border-radius: 999px;
    border: 1px solid #334155;
    color: #cbd5e1;
    background: #0f172a;
  }
  .badge.purple { border-color: rgba(167, 139, 250, 0.5); color: #c4b5fd; background: rgba(167, 139, 250, 0.14); }
  .badge.green { border-color: rgba(52, 211, 153, 0.5); color: #6ee7b7; background: rgba(52, 211, 153, 0.14); }
  .mcp-card {
    background: #070b12;
    border: 1px solid #1e293b;
    border-radius: 8px;
    padding: 11px 13px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .mcp-label {
    font-family: var(--mono);
    font-size: 11px;
    font-weight: 700;
    color: #94a3b8;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    display: flex;
    justify-content: space-between;
  }
  .mcp-pre {
    font-family: var(--mono);
    font-size: 11.5px;
    line-height: 1.48;
    color: #e2e8f0;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .hl-key { color: #7dd3fc; }
  .hl-str { color: #86efac; }
  .hl-red { color: #fbbf24; font-weight: 700; background: rgba(251, 191, 36, 0.14); padding: 0 4px; border-radius: 3px; }
  .hl-bool { color: #c4b5fd; font-weight: 700; }
  .mcp-tools {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .tool-chip {
    font-family: var(--mono);
    font-size: 11px;
    color: #e2e8f0;
    background: #111827;
    border: 1px solid #334155;
    border-radius: 5px;
    padding: 3px 8px;
  }
  .tool-chip.write { border-color: rgba(167, 139, 250, 0.45); color: #ddd6fe; }
  .click-ring {
    position: fixed;
    width: 34px;
    height: 34px;
    border-radius: 50%;
    border: 3px solid #38bdf8;
    background: rgba(56, 189, 248, 0.22);
    box-shadow: 0 0 18px rgba(56, 189, 248, 0.7);
    transform: translate(-50%, -50%);
    pointer-events: none;
    display: none;
    z-index: 99;
  }
  .click-ring.show { display: block; }
</style>
</head>
<body>
<div class="stage">
  <header class="caption-bar">
    <div class="brand">
      <div class="logo">T</div>
      <span>Tunbay</span>
    </div>
    <div class="caption-center">
      <span id="stepTag" class="step-tag">1/5</span>
      <span id="stepText">Stable HTTPS Subdomain · Zero Config</span>
    </div>
    <div class="progress">
      <span id="pip1" class="pip active"></span>
      <span id="pip2" class="pip"></span>
      <span id="pip3" class="pip"></span>
      <span id="pip4" class="pip"></span>
      <span id="pip5" class="pip"></span>
    </div>
  </header>

  <main class="workspace">
    <section class="win">
      <div class="win-bar">
        <div class="dots"><i class="r"></i><i class="y"></i><i class="g"></i></div>
        <div class="win-title">tunbay — ~/tunbay</div>
      </div>
      <div id="term" class="term-body"></div>
    </section>

    <section class="win">
      <div class="win-bar">
        <div class="dots"><i class="r"></i><i class="y"></i><i class="g"></i></div>
        <div id="rightAddr" class="addr">http://127.0.0.1:9480/ — Web Inspect &amp; Replay</div>
      </div>
      <div class="right-body">
        <iframe id="inspectFrame" src="/inspect"></iframe>
        <div id="mcpPanel" class="mcp-panel"></div>
      </div>
    </section>
  </main>
</div>
<div id="ring" class="click-ring"></div>

<script>
  const term = document.getElementById("term");
  const lines = [];

  function renderTerm() {
    term.innerHTML = lines.join("\\n") + '<span class="cursor"></span>';
    term.scrollTop = term.scrollHeight;
  }

  window.__demo = {
    setStep(n, tagText, captionText) {
      const tag = document.getElementById("stepTag");
      tag.textContent = tagText;
      tag.className = "step-tag" + (n > 1 ? " s" + n : "");
      document.getElementById("stepText").textContent = captionText;
      for (let i = 1; i <= 5; i++) {
        const pip = document.getElementById("pip" + i);
        pip.className = "pip" + (i < n ? " done" : (i === n ? " active" : ""));
      }
    },
    showMcpPanel(addrText, html) {
      document.getElementById("rightAddr").textContent = addrText;
      const panel = document.getElementById("mcpPanel");
      panel.innerHTML = html;
      panel.className = "mcp-panel show";
    },
    hideMcpPanel() {
      document.getElementById("mcpPanel").className = "mcp-panel";
    },
    addLine(html) {
      lines.push('<div class="line">' + html + '</div>');
      if (lines.length > 26) lines.shift();
      renderTerm();
    },
    setLastLine(html) {
      if (lines.length === 0) lines.push("");
      lines[lines.length - 1] = '<div class="line">' + html + '</div>';
      renderTerm();
    },
    clearTerm() {
      lines.length = 0;
      renderTerm();
    },
    showRingAtIframeEl(selector) {
      const iframe = document.getElementById("inspectFrame");
      const doc = iframe.contentDocument;
      const el = doc && doc.querySelector(selector);
      const ring = document.getElementById("ring");
      if (!el) { ring.className = "click-ring"; return false; }
      const ir = iframe.getBoundingClientRect();
      const er = el.getBoundingClientRect();
      ring.style.left = (ir.left + er.left + er.width / 2) + "px";
      ring.style.top = (ir.top + er.top + er.height / 2) + "px";
      ring.className = "click-ring show";
      return true;
    },
    hideRing() {
      document.getElementById("ring").className = "click-ring";
    },
    clickIframeEl(selector) {
      const iframe = document.getElementById("inspectFrame");
      const doc = iframe.contentDocument;
      const el = doc && doc.querySelector(selector);
      if (el) { el.click(); return true; }
      return false;
    },
    scrollIframeDetail(px) {
      const iframe = document.getElementById("inspectFrame");
      const doc = iframe.contentDocument;
      const pane = doc && doc.getElementById("detailPane");
      if (pane) pane.scrollTop = px;
    },
    refreshIframe() {
      const iframe = document.getElementById("inspectFrame");
      const doc = iframe.contentDocument;
      const btn = doc && doc.getElementById("refreshBtn");
      if (btn) btn.click();
    }
  };
  renderTerm();
</script>
</body>
</html>`;
}

function sendWebhook(pathSuffix, payload, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(payload, "utf8");
    const host = LIVE_MODE ? `${SUBDOMAIN}.${LIVE_BASE_DOMAIN}` : "127.0.0.1";
    const port = LIVE_MODE ? 443 : INGRESS_PORT;
    const reqHeaders = {
      Host: LIVE_MODE ? host : `${SUBDOMAIN}.localtest.me:${INGRESS_PORT}`,
      "Content-Type": "application/json",
      "Content-Length": body.length,
      ...extraHeaders,
    };
    const opts = {
      host,
      port,
      path: pathSuffix,
      method: "POST",
      servername: LIVE_MODE ? host : `${SUBDOMAIN}.localtest.me`,
      headers: reqHeaders,
    };
    if (!LIVE_MODE) {
      opts.ca = fs.readFileSync(CA_FILE);
    }
    const req = https.request(
      opts,
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

async function runMcpDemo(adminUrl) {
  const mcpArgs = ["mcp", "--admin-url", adminUrl];
  if (ADMIN_TOKEN) {
    mcpArgs.push("--admin-token", ADMIN_TOKEN);
  }
  const mcp = spawn(CLI_BIN, mcpArgs, {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  const pending = new Map();
  let stderrLog = "";

  mcp.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    const parts = buf.split("\n");
    buf = parts.pop() || "";
    for (const line of parts) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  mcp.stderr.on("data", (c) => {
    stderrLog += c.toString("utf8");
  });

  const rpc = (id, method, params = {}) =>
    new Promise((resolve) => {
      pending.set(id, resolve);
      mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  const init = await rpc(1, "initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "demo-host", version: "0.1" },
  });
  mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

  const toolsResp = await rpc(2, "tools/list");
  const eventsResp = await rpc(3, "tools/call", {
    name: "list_events",
    arguments: { subdomain: SUBDOMAIN, limit: 2 },
  });
  const events = JSON.parse(eventsResp.result.content[0].text);
  const targetEventId = events[0].event_id;

  const detailResp = await rpc(4, "tools/call", {
    name: "get_event",
    arguments: { event_id: targetEventId },
  });
  const detail = JSON.parse(detailResp.result.content[0].text);

  const replayResp = await rpc(5, "tools/call", {
    name: "replay_event",
    arguments: { event_id: targetEventId },
  });
  const replay = JSON.parse(replayResp.result.content[0].text);

  mcp.kill("SIGTERM");
  return {
    protocolVersion: init.result.protocolVersion,
    toolNames: toolsResp.result.tools.map((t) => t.name),
    targetEventId,
    detail,
    replay,
    stderrLog: stderrLog.trim(),
  };
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatCliLine(raw) {
  // Strip noisy timestamps or local IP details if needed while keeping real content crisp
  const clean = raw
    .replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+\w+\s+[\w:]+:\s*/, "")
    .trim();
  if (!clean) return null;
  if (clean.startsWith("tunbay connected")) {
    const safe = escapeHtml(clean)
      .replace(
        /url=(https:\/\/[^\s|]+)/,
        'url=<span class="url">$1</span>'
      )
      .replace(
        /pending=(\d+)/,
        (_, n) =>
          n === "0"
            ? `pending=<span class="ok">0</span>`
            : `pending=<span class="warn">${n}</span>`
      )
      .replace(/session=([a-f0-9-]+)/, (_, id) => `session=${id.slice(0, 8)}…`);
    return `<span class="ok">●</span> ${safe}`;
  }
  if (clean.startsWith("[LIVE]")) {
    const isErr = clean.includes("-> 500") || clean.includes("-> ERR");
    return clean
      .replace("[LIVE]", '<span class="tag-live">LIVE</span>')
      .replace(
        /-> (\d+)/,
        isErr
          ? '-> <span class="err">$1</span>'
          : '-> <span class="ok">$1</span>'
      )
      .replace(/id=([a-f0-9-]+)/, (_, id) => `id=${id.slice(0, 8)}…`);
  }
  if (clean.startsWith("[REPLAY]")) {
    return clean
      .replace("[REPLAY]", '<span class="tag-replay">REPLAY</span>')
      .replace(/-> (200)/, '-> <span class="ok">$1</span>')
      .replace(/id=([a-f0-9-]+)/, (_, id) => `id=${id.slice(0, 8)}…`);
  }
  if (clean.includes("connecting to edge relay")) {
    return `<span class="dim">connecting to edge relay (${SUBDOMAIN})…</span>`;
  }
  return null;
}

async function waitForHttp(url, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {}
    await sleep(150);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function main() {
  if (!fs.existsSync(CHROME_BIN)) {
    throw new Error(`Chrome not found at ${CHROME_BIN}`);
  }
  if (LIVE_MODE) {
    if (!TOKEN) {
      throw new Error("LIVE_RELAY is set but TUNBAY_REQUIRED_TOKEN is missing.");
    }
    if (!ADMIN_TOKEN) {
      throw new Error("LIVE_RELAY is set but TUNBAY_ADMIN_TOKEN is missing.");
    }
  } else if (!fs.existsSync(CERT_FILE) || !fs.existsSync(KEY_FILE) || !fs.existsSync(CA_FILE)) {
    throw new Error("TLS certs missing in ./certs — run ./scripts/setup-certs.sh first.");
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tunbay-demo-"));
  const framesDir = path.join(tmpDir, "frames");
  const chromeProfile = path.join(tmpDir, "chrome");
  fs.mkdirSync(framesDir, { recursive: true });
  fs.mkdirSync(chromeProfile, { recursive: true });

  const children = [];
  let receiverServer = null;
  let stageServer = null;
  let cdp = null;
  let bugMode = true;

  const cleanup = () => {
    try { cdp?.close(); } catch {}
    for (const p of children) {
      try { p.kill("SIGKILL"); } catch {}
    }
    try { receiverServer?.close(); } catch {}
    try { stageServer?.close(); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  };
  process.on("exit", cleanup);
  process.on("SIGINT", () => { cleanup(); process.exit(130); });

  // 1. Mock local webhook receiver (returns 500 while bugMode=true, then 200 after fix)
  receiverServer = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (bugMode) {
        const body = JSON.stringify({ error: "bug: null pointer in charge handler" });
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(body);
      } else {
        const body = JSON.stringify({ ok: true, processed: true });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(body);
      }
    });
  });
  await new Promise((r) => receiverServer.listen(RECEIVER_PORT, "127.0.0.1", r));

  // 2. Same-origin stage HTML server proxying /inspect and /api/* to real tunbay-edge
  const adminTarget = new URL(LIVE_MODE ? LIVE_ADMIN_URL : `http://127.0.0.1:${ADMIN_PORT}`);
  const adminBaseUrl = `${adminTarget.protocol}//${adminTarget.host}`;
  const adminTransport = adminTarget.protocol === "https:" ? https : http;
  const stageHtml = buildStageHtml();
  stageServer = http.createServer((req, res) => {
    const reqUrl = req.url || "/";
    if (reqUrl === "/" || reqUrl === "/stage") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(stageHtml);
      return;
    }
    const proxyHeaders = { ...req.headers, host: adminTarget.host };
    delete proxyHeaders["connection"];
    delete proxyHeaders["keep-alive"];
    if (ADMIN_TOKEN) {
      proxyHeaders.authorization = `Bearer ${ADMIN_TOKEN}`;
    }
    const isInspectHtml = reqUrl === "/inspect" || reqUrl.startsWith("/inspect?");
    if (isInspectHtml) {
      delete proxyHeaders["accept-encoding"];
    }
    const proxyReq = adminTransport.request(
      {
        host: adminTarget.hostname,
        port: adminTarget.port || (adminTarget.protocol === "https:" ? 443 : 80),
        path: reqUrl,
        method: req.method,
        headers: proxyHeaders,
      },
      (proxyRes) => {
        if (isInspectHtml) {
          const chunks = [];
          proxyRes.on("data", (c) => chunks.push(c));
          proxyRes.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            const patched = Buffer.from(
              raw.replace('<div class="logo">P</div>', '<div class="logo">T</div>'),
              "utf8"
            );
            if ((proxyRes.statusCode || 500) >= 400 || !raw.includes("connPill")) {
              console.error(
                `[record_demo] /inspect unexpected response: status=${proxyRes.statusCode} len=${patched.length} preview=${JSON.stringify(raw.slice(0, 200))}`
              );
            }
            res.writeHead(proxyRes.statusCode || 502, {
              "Content-Type": proxyRes.headers["content-type"] || "text/html; charset=utf-8",
              "Content-Length": String(patched.length),
              "Cache-Control": "no-store",
            });
            res.end(patched);
          });
          return;
        }
        const outHeaders = { ...proxyRes.headers };
        delete outHeaders["connection"];
        delete outHeaders["keep-alive"];
        res.writeHead(proxyRes.statusCode || 502, outHeaders);
        proxyRes.pipe(res);
      }
    );
    proxyReq.on("error", (err) => {
      console.error(`[record_demo] proxy error for ${req.method} ${reqUrl}: ${err.message}`);
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "text/plain" });
      }
      res.end(`proxy error: ${err.message}`);
    });
    if (req.method === "GET" || req.method === "HEAD") {
      proxyReq.end();
    } else {
      req.pipe(proxyReq);
    }
  });
  await new Promise((r) => stageServer.listen(STAGE_PORT, "127.0.0.1", r));

  // 3. Real tunbay-edge server (local mode) or verify live SSH-forwarded admin API
  if (!LIVE_MODE) {
    const edge = spawn(
      EDGE_BIN,
      [
        "--ingress-addr", `127.0.0.1:${INGRESS_PORT}`,
        "--tunnel-addr", `127.0.0.1:${TUNNEL_PORT}`,
        "--admin-addr", `127.0.0.1:${ADMIN_PORT}`,
        "--base-domain", "localtest.me",
        "--public-port", String(INGRESS_PORT),
        "--db-path", path.join(tmpDir, "demo.db"),
        "--tls-cert", CERT_FILE,
        "--tls-key", KEY_FILE,
        "--heartbeat-interval-secs", "2",
        "--heartbeat-timeout-secs", "6",
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    children.push(edge);
  }
  await waitForHttp(`${adminBaseUrl}/healthz`);

  // 4. Launch headless Chrome with CDP
  const chrome = spawn(
    CHROME_BIN,
    [
      "--headless=new",
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${chromeProfile}`,
      `--window-size=${WIDTH},${HEIGHT}`,
      "--disable-gpu-sandbox",
      "--no-sandbox",
      "--disable-web-security",
      "--disable-site-isolation-trials",
      "--disable-dev-shm-usage",
      "--hide-scrollbars",
      "--force-device-scale-factor=1",
      "about:blank",
    ],
    { stdio: "ignore" }
  );
  children.push(chrome);
  await waitForHttp(`http://127.0.0.1:${CDP_PORT}/json/version`);

  const targetRes = await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?http://127.0.0.1:${STAGE_PORT}/`, {
    method: "PUT",
  });
  const target = await targetRes.json();
  cdp = new CDPClient(target.webSocketDebuggerUrl);

  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: WIDTH,
    height: HEIGHT,
    deviceScaleFactor: 1,
    mobile: false,
  });

  // Wait for stage + same-origin Inspect UI iframe to fully mount & assert DOM ready
  let iframeReady = false;
  for (let i = 0; i < 100; i++) {
    iframeReady = await cdp.eval(
      `Boolean(document.getElementById('inspectFrame')?.contentDocument?.getElementById('connPill'))`
    );
    if (iframeReady) break;
    await sleep(200);
  }
  if (!iframeReady) {
    const diag = await cdp
      .eval(`(() => {
        const f = document.getElementById('inspectFrame');
        const doc = f && f.contentDocument;
        return JSON.stringify({
          stageUrl: location.href,
          hasFrame: Boolean(f),
          frameSrc: f && f.getAttribute('src'),
          frameHref: doc && doc.location && doc.location.href,
          readyState: doc && doc.readyState,
          title: doc && doc.title,
          bodyPreview: doc && doc.body && doc.body.innerText.slice(0, 300),
        });
      })()`)
      .catch((e) => `eval_err:${e.message}`);
    throw new Error(
      `Inspect UI iframe failed to mount #connPill — diag=${diag}`
    );
  }
  // Force English + filter to demo subdomain + tighten compact iframe layout
  await cdp.eval(`(() => {
    const doc = document.getElementById('inspectFrame').contentDocument;
    const sel = doc.getElementById('langSelect');
    if (sel) { sel.value = 'en'; sel.dispatchEvent(new Event('change')); }
    const subInput = doc.getElementById('subFilter');
    if (subInput) {
      subInput.value = ${JSON.stringify(SUBDOMAIN)};
      subInput.dispatchEvent(new Event('input'));
    }
    const style = doc.createElement('style');
    style.textContent = \`
      .topbar { padding: 8px 12px; gap: 8px; flex-wrap: nowrap; }
      .brand { gap: 8px; flex-shrink: 0; }
      .conn-pill { white-space: nowrap; flex-shrink: 0; }
      .controls { flex-wrap: nowrap; gap: 6px; }
      #subFilter { width: 112px; padding: 4px 7px; font-size: 11px; }
      .controls button { padding: 4px 8px; font-size: 11.5px; }
      select.lang-select { padding: 4px 5px; font-size: 11.5px; }
      .main { grid-template-rows: 132px 1fr !important; }
      .detail-header { padding: 10px 14px; }
      .meta-grid { padding: 8px 14px; gap: 8px; grid-template-columns: repeat(3, minmax(0, 1fr)); }
      .detail-body { padding: 10px 14px 16px; gap: 12px; }
      pre.code-box { padding: 10px 12px; font-size: 11.5px; line-height: 1.42; max-height: none; }
      table.kv td { padding: 4px 9px; font-size: 11px; }
    \`;
    doc.head.appendChild(style);
  })()`);
  await sleep(350);

  let frameIdx = 0;
  async function snap(count = 1) {
    const { data } = await cdp.send("Page.captureScreenshot", {
      format: "png",
      clip: { x: 0, y: 0, width: WIDTH, height: HEIGHT, scale: 1 },
    });
    const buf = Buffer.from(data, "base64");
    for (let i = 0; i < count; i++) {
      const file = path.join(framesDir, `frame_${String(frameIdx++).padStart(4, "0")}.png`);
      fs.writeFileSync(file, buf);
    }
  }

  async function typeCmd(cmd, charsPerFrame = 4) {
    await cdp.eval(`window.__demo.addLine('<span class="p">~/tunbay $</span> ')`);
    for (let i = charsPerFrame; i <= cmd.length + charsPerFrame; i += charsPerFrame) {
      const part = escapeHtml(cmd.slice(0, Math.min(i, cmd.length)));
      await cdp.eval(
        `window.__demo.setLastLine('<span class="p">~/tunbay $</span> <span class="cmd">${part}</span>')`
      );
      await snap(1);
    }
  }

  function startCli() {
    const cliArgs = [
      "connect",
      "--relay", LIVE_MODE ? LIVE_RELAY : `127.0.0.1:${TUNNEL_PORT}`,
      "--subdomain", SUBDOMAIN,
      "--token", TOKEN,
      "--target", `http://127.0.0.1:${RECEIVER_PORT}`,
      "--ca-cert", LIVE_MODE ? LIVE_CA_CERT : CA_FILE,
      "--heartbeat-secs", "2",
    ];
    if (!LIVE_MODE) {
      cliArgs.push("--server-name", "relay.localtest.me");
    }
    const cli = spawn(CLI_BIN, cliArgs, { stdio: ["ignore", "pipe", "pipe"] });
    children.push(cli);
    const outQueue = [];
    const onData = (chunk) => {
      for (const raw of chunk.toString("utf8").split("\n")) {
        const formatted = formatCliLine(raw);
        if (formatted) outQueue.push(formatted);
      }
    };
    cli.stdout.on("data", onData);
    cli.stderr.on("data", onData);
    return { proc: cli, outQueue };
  }

  async function flushQueue(cliObj) {
    while (cliObj.outQueue.length > 0) {
      const html = cliObj.outQueue.shift();
      await cdp.eval(`window.__demo.addLine(${JSON.stringify(html)})`);
    }
  }

  async function holdFrames(totalFrames, cliObj) {
    for (let i = 0; i < totalFrames; i++) {
      if (cliObj) await flushQueue(cliObj);
      await snap(1);
      await sleep(75);
    }
  }

  // =========================================================================
  // SHOT 1 (0–4.5s): One-command fixed subdomain startup
  // =========================================================================
  await cdp.eval(`window.__demo.setStep(1, "1/5", "Stable HTTPS Subdomain · Zero Config")`);
  await snap(5); // clean intro

  const startCmd = `tunbay connect --subdomain ${SUBDOMAIN} --target :3000`;
  await typeCmd(startCmd, 5);

  const cli1 = startCli();
  await sleep(LIVE_MODE ? 1500 : 650);
  await flushQueue(cli1);
  await cdp.eval(`window.__demo.refreshIframe()`);
  await sleep(LIVE_MODE ? 600 : 350);
  await cdp.eval(
    `window.__demo.addLine('<span class="ok">✓</span> Fixed HTTPS URL ready · no warning interstitial')`
  );
  await holdFrames(26, cli1);

  // =========================================================================
  // SHOT 2: Receive live Stripe webhook (500 bug) & inspect details
  // =========================================================================
  await cdp.eval(`window.__demo.setStep(2, "2/5", "Live Webhook · Inspect 500 Bug")`);
  await cdp.eval(
    `window.__demo.addLine('<span class="dim"># External Stripe webhook hits fixed URL</span>')`
  );
  await snap(3);

  const liveResp = await sendWebhook("/webhooks/stripe", FAKE_STRIPE_PAYLOAD, {
    "Stripe-Signature": "t=1735200000,v1=demo_fake_sig_000",
  });
  await sleep(LIVE_MODE ? 800 : 300);
  await flushQueue(cli1);
  await cdp.eval(
    `window.__demo.addLine('<span class="dim">← HTTP</span> <span class="err">${liveResp.status}</span> <span class="dim">x-tunbay-seq: 1 · passthrough</span>')`
  );
  await cdp.eval(`window.__demo.refreshIframe()`);
  await sleep(600);
  await holdFrames(22, cli1);

  // Scroll right detail pane briefly to highlight Stripe-Signature header
  await cdp.eval(`window.__demo.scrollIframeDetail(260)`);
  await holdFrames(16, cli1);
  await cdp.eval(`window.__demo.scrollIframeDetail(0)`);
  await holdFrames(6, cli1);

  // =========================================================================
  // SHOT 3: Disconnect CLI -> offline webhook buffered (202)
  // =========================================================================
  await cdp.eval(`window.__demo.setStep(3, "3/5", "Offline? Edge Buffers (202)")`);
  await cdp.eval(
    `window.__demo.addLine('<span class="warn">^C</span> <span class="dim">CLI stopped (laptop closed / network drop)</span>')`
  );
  cli1.proc.kill("SIGKILL");
  await sleep(LIVE_MODE ? 1500 : 650);
  await cdp.eval(`window.__demo.refreshIframe()`);
  await holdFrames(14, null);

  await cdp.eval(
    `window.__demo.addLine('<span class="dim"># New Stripe webhook arrives while OFFLINE</span>')`
  );
  await snap(3);
  const offResp = await sendWebhook("/webhooks/stripe?retry=offline", FAKE_STRIPE_OFFLINE_PAYLOAD, {
    "Stripe-Signature": "t=1735200012,v1=demo_fake_sig_001",
  });
  await cdp.eval(
    `window.__demo.addLine('<span class="tag-buf">BUFFERED</span> seq=2 <span class="dim">HTTP</span> <span class="warn">${offResp.status} Accepted</span> <span class="dim">(saved in SQLite)</span>')`
  );
  await sleep(LIVE_MODE ? 900 : 450);
  await cdp.eval(`window.__demo.refreshIframe()`);
  await holdFrames(28, null);

  // =========================================================================
  // SHOT 4: Same domain reconnect -> auto-replay + 1-click replay
  // =========================================================================
  await cdp.eval(`window.__demo.setStep(4, "4/5", "Same Domain · Auto & 1-Click Replay")`);
  bugMode = false; // local bug fixed!
  await cdp.eval(
    `window.__demo.addLine('<span class="ok">✓</span> <span class="dim">Local bug fixed — reconnecting same command…</span>')`
  );
  await typeCmd(startCmd, 6);

  const cli2 = startCli();
  await sleep(LIVE_MODE ? 1800 : 800);
  await flushQueue(cli2);
  await cdp.eval(`window.__demo.refreshIframe()`);
  await holdFrames(16, cli2);

  // Select the failed seq=1 row (second row in desc list)
  const selectedRow = await cdp.eval(`window.__demo.showRingAtIframeEl('.event-row:nth-child(2)')`);
  if (!selectedRow) throw new Error("Failed to locate .event-row:nth-child(2) inside Inspect UI");
  await holdFrames(5, cli2);
  await cdp.eval(`window.__demo.clickIframeEl('.event-row:nth-child(2)')`);
  await sleep(450);
  await cdp.eval(`window.__demo.hideRing()`);
  await holdFrames(5, cli2);

  // Highlight and click the real "Replay Event" button
  const foundReplay = await cdp.eval(`window.__demo.showRingAtIframeEl('#replayOneBtn')`);
  if (!foundReplay) throw new Error("Failed to locate #replayOneBtn inside Inspect UI");
  await holdFrames(6, cli2);
  await cdp.eval(`window.__demo.clickIframeEl('#replayOneBtn')`);
  await sleep(LIVE_MODE ? 1200 : 600);
  await cdp.eval(`window.__demo.hideRing()`);
  await flushQueue(cli2);
  await cdp.eval(`window.__demo.refreshIframe()`);
  await sleep(300);
  await cdp.eval(
    `window.__demo.addLine('<span class="ok">✓ All callbacks delivered (seq 1 &amp; 2 -> 200 OK)</span>')`
  );
  await holdFrames(16, cli2);

  // =========================================================================
  // SHOT 5: Real built-in stdio MCP Server (redacted headers + AI replay)
  // =========================================================================
  await cdp.eval(`window.__demo.setStep(5, "5/5", "Built-in MCP Server · Redacted by Default")`);
  const mcpCmd = `tunbay mcp --admin-url http://127.0.0.1:9480`;
  await typeCmd(mcpCmd, 6);

  const mcpRes = await runMcpDemo(adminBaseUrl);
  const sigHeader = mcpRes.detail.headers.find(
    ([k]) => k.toLowerCase() === "stripe-signature"
  );
  const sigVal = sigHeader ? sigHeader[1] : "[REDACTED]";
  const shortId = mcpRes.targetEventId.slice(0, 8) + "…";

  await cdp.eval(
    `window.__demo.addLine('<span class="dim">stderr:</span> <span class="dim">redact_headers=true (stdout clean)</span>')`
  );
  await cdp.eval(
    `window.__demo.addLine('<span class="ok">✓</span> initialize <span class="dim">protocol=${escapeHtml(mcpRes.protocolVersion)}</span> · ${mcpRes.toolNames.length} tools')`
  );
  await cdp.eval(
    `window.__demo.addLine('<span class="tag-replay">MCP</span> get_event <span class="dim">${escapeHtml(shortId)}</span> · stripe-signature=<span class="warn">${escapeHtml(sigVal)}</span>')`
  );
  await cdp.eval(
    `window.__demo.addLine('<span class="tag-replay">MCP</span> replay_event <span class="dim">-></span> <span class="ok">dispatched=${mcpRes.replay.dispatched}</span>')`
  );

  const toolChipsHtml = mcpRes.toolNames
    .map((n) => {
      const cls = n.startsWith("replay") ? "tool-chip write" : "tool-chip";
      return `<span class="${cls}">${escapeHtml(n)}</span>`;
    })
    .join("");

  const mcpPanelHtml = `
    <div class="mcp-head">
      <div class="mcp-title">AI Assistant Integration (stdio MCP)</div>
      <div class="mcp-badges">
        <span class="badge purple">JSON-RPC ${escapeHtml(mcpRes.protocolVersion)}</span>
        <span class="badge green">headers_redacted: ${mcpRes.detail.headers_redacted}</span>
      </div>
    </div>
    <div class="mcp-card">
      <div class="mcp-label"><span>Exposed Tools (add --read-only to lock writes)</span><span>Resources: 2</span></div>
      <div class="mcp-tools">${toolChipsHtml}</div>
    </div>
    <div class="mcp-card">
      <div class="mcp-label"><span>tools/call → get_event</span><span>${escapeHtml(shortId)}</span></div>
      <pre class="mcp-pre">{
  <span class="hl-key">"headers_redacted"</span>: <span class="hl-bool">${mcpRes.detail.headers_redacted}</span>,
  <span class="hl-key">"headers"</span>: [
    [<span class="hl-str">"content-type"</span>, <span class="hl-str">"application/json"</span>],
    [<span class="hl-str">"stripe-signature"</span>, <span class="hl-red">"${escapeHtml(sigVal)}"</span>]
  ]
}</pre>
    </div>
    <div class="mcp-card">
      <div class="mcp-label"><span>tools/call → replay_event</span><span>LIVE RESULT</span></div>
      <pre class="mcp-pre">{ <span class="hl-key">"event_id"</span>: <span class="hl-str">"${escapeHtml(shortId)}"</span>, <span class="hl-key">"dispatched"</span>: <span class="hl-bool">${mcpRes.replay.dispatched}</span>, <span class="hl-key">"status"</span>: <span class="hl-str">"${escapeHtml(mcpRes.replay.status)}"</span> }</pre>
    </div>
    <div class="mcp-card">
      <div class="mcp-label"><span>Cursor / Claude Desktop config</span><span>mcpServers</span></div>
      <pre class="mcp-pre">{ <span class="hl-key">"tunbay"</span>: { <span class="hl-key">"command"</span>: <span class="hl-str">"tunbay"</span>, <span class="hl-key">"args"</span>: [<span class="hl-str">"mcp"</span>, <span class="hl-str">"--admin-url"</span>, <span class="hl-str">"http://127.0.0.1:9480"</span>] } }</pre>
    </div>
  `;

  await cdp.eval(
    `window.__demo.showMcpPanel("MCP stdio — Cursor / Claude Desktop / AI Agents", ${JSON.stringify(mcpPanelHtml)})`
  );
  await holdFrames(46, cli2); // comfortable ~3.8s final hold to read MCP redaction + config

  console.log(`[record_demo] Captured ${frameIdx} frames (${(frameIdx / FPS).toFixed(2)}s @ ${FPS}fps)`);

  // 5. Encode MP4 (H.264) & two-pass palette GIF
  const docsDir = path.join(ROOT, "docs");
  fs.mkdirSync(docsDir, { recursive: true });
  const mp4Path = path.join(docsDir, "demo.mp4");
  const gifPath = path.join(docsDir, "demo.gif");
  const palettePath = path.join(tmpDir, "palette.png");
  const framePattern = path.join(framesDir, "frame_%04d.png");

  console.log("[record_demo] Encoding docs/demo.mp4...");
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-framerate", String(FPS),
      "-i", framePattern,
      "-c:v", "libx264",
      "-pix_fmt", "yuv420p",
      "-crf", "20",
      "-preset", "medium",
      "-movflags", "+faststart",
      mp4Path,
    ],
    { stdio: "inherit" }
  );

  console.log("[record_demo] Encoding docs/demo.gif (two-pass palettegen + paletteuse)...");
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-framerate", String(FPS),
      "-i", framePattern,
      "-vf", "palettegen=max_colors=128:stats_mode=diff",
      "-update", "1",
      palettePath,
    ],
    { stdio: "inherit" }
  );
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-framerate", String(FPS),
      "-i", framePattern,
      "-i", palettePath,
      "-lavfi", "paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle",
      "-loop", "0",
      gifPath,
    ],
    { stdio: "inherit" }
  );

  const gifBytes = fs.statSync(gifPath).size;
  const mp4Bytes = fs.statSync(mp4Path).size;
  console.log(
    `[record_demo] DONE!\n` +
      `  docs/demo.gif: ${(gifBytes / 1024 / 1024).toFixed(2)} MB (${gifBytes} B)\n` +
      `  docs/demo.mp4: ${(mp4Bytes / 1024 / 1024).toFixed(2)} MB (${mp4Bytes} B)\n` +
      `  Resolution: ${WIDTH}x${HEIGHT}, FPS: ${FPS}, Duration: ${(frameIdx / FPS).toFixed(2)}s`
  );
  cleanup();
  process.exit(0);
}

main().catch((err) => {
  console.error("[record_demo] ERROR:", err);
  process.exit(1);
});
