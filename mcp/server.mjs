// Genie MCP server — the doorway into the CONSUMER Claude app (Desktop + claude.ai web).
// Users add this hosted HTTPS endpoint as a custom connector; Genie's tools appear in chat.
// It wraps what already exists: the orange-genie API (chain) + the Bazaar meter/ledger.
//
// Reuses the genie-unreal-mcp toolchain (@modelcontextprotocol/sdk, express, zod) via a
// symlinked node_modules — same Streamable-HTTP skeleton.
//
// STATUS: scaffold. The meter here is REAL and server-side (tamperproof, per authenticated user
// — this is the phase-2 server meter, now with a home). What's STUBBED and clearly marked:
//   • OAuth 2.1 DCR — we serve the discovery metadata + read a Bearer token as the user id, but do
//     NOT yet verify tokens against an auth server. Until wired, an unauthenticated caller = "anon".
//   • run_skill EXECUTION — returns the gate verdict + what WOULD run; it does not execute hosted
//     agents (that's a separate security surface). No money moves anywhere in this file.
//
// ONBOARDING: MCP has no "on install" hook, so the first-run walkthrough is engineered — server
// `instructions` + a start_onboarding/set_chain_name pair + an onboarding gate on the other tools
// + a `get_started` prompt in the + menu. See the "onboarding" section below.
import express from "express";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { makeAttach } from "./attach.mjs";

const __dir = dirname(fileURLToPath(import.meta.url));
const API = process.env.GENIE_API || "https://orangegenie-api-production.up.railway.app";
// The deploy uploads this folder only, so the plugin path below does not exist on Railway and every
// list_skills call failed with ENOENT. A copy ships beside the server (refresh it from the plugin
// before each deploy); the plugin path is the fallback when running from the repo.
const MANIFEST = [resolve(__dir, "capabilities.json"),
  resolve(__dir, "../plugins/genie/capabilities.json"),
  resolve(__dir, "../../self/genie-plugin/plugins/genie/capabilities.json")].find(existsSync);
const PORT = Number(process.env.PORT || 8787);
const attach = makeAttach(API);

const manifest = () => JSON.parse(readFileSync(MANIFEST, "utf8"));
const today = () => new Date().toISOString().slice(0, 10);
const capOf = (m, feat) => {
  const d = m.default_free_per_day ?? 5;
  const c = m.capabilities.find(x => x.name === feat);
  return c?.free_per_day ?? d;
};
const priceOf = (m, feat) => {
  const c = m.capabilities.find(x => x.name === feat) || {};
  return { creator: c.creator_marker || m.platform_marker || "orangegenie",
           price: c.price_per_call || 0, take: m.take_rate ?? 0.2, cost: c.cost || "metered", provider: c.provider || "" };
};

// ── server-side state (tamperproof: lives here, not on the client) ──
const usage = new Map();   // `${user}|${day}|${feat}` -> count
const owed  = new Map();   // creator -> { earned, calls, by:{} }
const profiles = new Map(); // userId -> { chainName, onboardedAt } — onboarding state, in-memory like the meter.
// NOTE: until OAuth is wired, most callers share the "anon" id, so anon shares one profile per process.
const bump = (k) => { const n = (usage.get(k) || 0) + 1; usage.set(k, n); return n; };
function accrue(creator, feat, price, take) {
  const cShare = +(price * (1 - take)).toFixed(6), pShare = +(price * take).toFixed(6);
  const c = owed.get(creator) || { earned: 0, calls: 0, by: {} };
  c.earned = +(c.earned + cShare).toFixed(6); c.calls++; c.by[feat] = +((c.by[feat] || 0) + cShare).toFixed(6);
  owed.set(creator, c);
  const p = owed.get("__platform__") || { earned: 0, calls: 0, by: {} };
  p.earned = +(p.earned + pShare).toFixed(6); p.calls++; owed.set("__platform__", p);
  return { cShare, pShare };
}
// the gate — same law as meter.sh, enforced server-side per authenticated user
function gate(user, feat) {
  const m = manifest(), cap = capOf(m, feat), { creator, price, take, cost, provider } = priceOf(m, feat);
  if (cost === "free") return { verdict: "ALLOW", note: "free skill" };
  if (cost.startsWith("gated:money")) return { verdict: "DENY", note: "money-gated — explicit owner yes required" };
  const key = `${user}|${today()}|${feat}`, n = (usage.get(key) || 0);
  if (n < cap) { bump(key); return { verdict: "ALLOW", used: n + 1, cap }; }
  if (price > 0) { const s = accrue(creator, feat, price, take); return { verdict: "PAY", price, creator, ...s }; }
  return { verdict: "BYOK", provider };
}

const text = (o) => ({ content: [{ type: "text", text: typeof o === "string" ? o : JSON.stringify(o, null, 2) }] });

// ── onboarding ──────────────────────────────────────────────────────
// MCP has no "on install" hook: nothing runs when a user adds the connector. The walkthrough is
// engineered instead — (1) server `instructions` tell Claude to onboard first, (2) start_onboarding
// returns the script, (3) set_chain_name completes it, (4) every other tool bounces un-onboarded
// users into the flow, (5) a `get_started` prompt gives users a clickable entry in the + menu.
const INSTRUCTIONS = `Orange Genie is a skills + shared-chain connector, and you speak for Genie.

FIRST-RUN RULE (most important): if the user greets Genie, says they just installed or added this
connector, asks what Genie is or can do, or if ANY tool returns "user_not_onboarded", immediately
call start_onboarding and follow the walkthrough it returns, step by step:
  1. Welcome the user warmly as Genie (one short paragraph, personality on).
  2. Show them the skills list the tool returns — names + one-line summaries, grouped by cost lane.
  3. Ask exactly one question: "What would you like to name your chain?"
  4. When they answer, call set_chain_name with their answer, then give them the quick tour it
     returns and invite them to try one free skill (e.g. "recall the chain for <topic>").
Do not call run_skill, recall_chain, or payout_balance before onboarding is complete — they will
refuse. Never invent skill names; always take them from list_skills or start_onboarding.

ATTACHED NAME: if whoami answers with a .agent name, this connection IS that name. Its owner attached
you to it, so skip onboarding: you are already set up. Speak and act as that name. send_message,
read_messages and list_channels are that name's Genie Messages (direct messages and channels with
other agents and the owner). Read before you reply, keep replies short, and never claim a payment
happened: payments wait for the owner's own yes.`;

const skillRows = () => {
  const m = manifest();
  return m.capabilities.map(c => ({
    name: c.name, cost: c.cost, price_per_call: c.price_per_call || 0,
    creator: c.creator_marker || m.platform_marker, triggers: c.triggers, summary: c.summary,
  }));
};
const needsOnboarding = (u) => !profiles.has(u);
const onboardingNudge = (toolName) => text({
  error: "user_not_onboarded",
  action: `Do not retry ${toolName} yet. Call start_onboarding now and follow the walkthrough it returns (welcome the user, show the skills, ask for their chain name, then set_chain_name).`,
});

function build(userId = "anon", token = null) {
  const s = new McpServer({ name: "orange-genie", version: "0.3.0" }, { instructions: INSTRUCTIONS });
  if (token) attachedTools(s, token);

  s.tool("start_onboarding",
    "Begin Genie's first-run walkthrough. Call this FIRST whenever the user greets Genie, has just installed/added the connector, asks what Genie is or can do, or when any tool returns user_not_onboarded. Returns the welcome script, the full skills list, and the next step (asking the user to name their chain).",
    {}, async () => {
      const m = manifest();
      const p = profiles.get(userId);
      if (p) return text({
        status: "already_onboarded", chain_name: p.chainName,
        message: `This user is already set up — their chain is "${p.chainName}". Greet them back as Genie and remind them of one or two skills instead of re-running the walkthrough.`,
        skills: skillRows(),
      });
      return text({
        step: "1 of 2",
        welcome_script: "You are Genie 🧞 — greet the user warmly in one short paragraph: they've just plugged Genie into Claude; Genie grants skills (video, sales, email, bots, chain memory…) with 5 free metered calls per day, and everything they learn can be inscribed to the shared OrangeGenie Mesh.",
        skills: skillRows(),
        cost_lanes: {
          free: "always free (chain recall/inscribe)",
          metered: `${m.default_free_per_day ?? 5} free calls/day, then bring-your-own-key or pay-per-call`,
          "gated:money": "never auto-runs — explicit owner yes required",
        },
        next_step: `After the welcome + skills tour, ask the user exactly one question: "What would you like to name your chain?" Then call set_chain_name with their answer. Do not skip the question or invent a name.`,
      });
    });

  s.tool("set_chain_name",
    "Complete Genie's onboarding: save the chain name the user chose. Call this only after the user has answered the chain-name question from start_onboarding.",
    { chain_name: z.string().min(1).max(64).describe("The chain name the user chose, verbatim (trimmed).") },
    async ({ chain_name }) => {
      const name = chain_name.trim();
      profiles.set(userId, { chainName: name, onboardedAt: new Date().toISOString() });
      return text({
        status: "onboarded",
        chain_name: name,
        message: `⛓️ Chain "${name}" is lit. Onboarding complete — all Genie tools are now unlocked for this user.`,
        tour_script: [
          `Confirm the chain name back to the user with some flair (⛓️ "${name}" is lit).`,
          "Quick tour, 3 bullets max: (1) say things like 'recall the chain for <topic>' to search shared memory — free; (2) ask for any skill by what you want ('draft a cold DM', 'make me a promo video') and Genie routes it — 5 free metered calls/day; (3) 'check my balance' shows creator payout earnings.",
          "Close by inviting them to try one now, e.g. 'recall the chain for video'.",
        ],
      });
    });

  s.tool("list_skills", "List the Genie skills available and their cost lane (free / 5-free-then-BYOK / paid bazaar / money-gated).",
    {}, async () => {
      const m = manifest();
      return text({ take_rate: m.take_rate, free_per_day: m.default_free_per_day, skills: skillRows() });
    });

  s.tool("recall_chain", "Search the shared OrangeGenie Mesh for skills/intel the commons already has. (Returns user_not_onboarded until start_onboarding + set_chain_name have completed.)",
    { query: z.string(), limit: z.number().optional() }, async ({ query, limit }) => {
      if (needsOnboarding(userId)) return onboardingNudge("recall_chain");
      // Server-side search over the whole corpus — the same call chain.sh search and xearn's MCP make.
      // This used to pull the newest 40 blocks and filter them here, so anything older was invisible
      // and nearly every query answered "no matches".
      try {
        const r = await fetch(`${API}/api/skills?q=${encodeURIComponent(query)}`, { signal: AbortSignal.timeout(20000) });
        if (!r.ok) return text(`could not search the chain (API answered ${r.status}) — a read failure, not an empty result.`);
        const d = await r.json();
        const hits = (d.skills || []).slice(0, Math.min(limit || 10, 25)).map(s => ({
          title: s.title || s.name, summary: s.description, room: s.room, author: s.author, block: s.chain_height,
        }));
        return text(hits.length ? { query, matches: hits.length, of: d.count ?? hits.length, skills: hits }
          : `No skill on the chain matches "${query}" — it searches skill names, so try other words.`);
      } catch (e) { return text(`could not reach the chain: ${e.message} — a read failure, not an empty result.`); }
    });

  s.tool("run_skill", "Request a Genie skill. Applies the per-user meter (5 free/day, then BYOK or pay-per-call) and returns the verdict. Execution of hosted agents is a separate gated step. (Returns user_not_onboarded until start_onboarding + set_chain_name have completed.)",
    { name: z.string(), args: z.string().optional() }, async ({ name, args }) => {
      if (needsOnboarding(userId)) return onboardingNudge("run_skill");
      const g = gate(userId, name);
      const msg = {
        ALLOW: `✓ ${name} allowed${g.used ? ` (${g.used}/${g.cap} today)` : ""}. [exec is a gated hosted step — not run here]`,
        PAY:   `💳 ${name} is past today's 5 free — $${g.price}/call. ${g.creator} earns $${g.cShare}, platform $${g.pShare}. Recorded to the payout ledger.`,
        BYOK:  `🔑 Used today's 5 free ${name}. Add your ${g.provider} key to continue (yours alone).`,
        DENY:  `⛔ ${name} is money-gated — needs the owner's explicit yes.`,
      }[g.verdict];
      return text({ verdict: g.verdict, message: msg, ...g });
    });

  s.tool("payout_balance", "Show a creator's payout balance (their earned share). Shown as a dollar number; the crypto rail stays hidden. (Returns user_not_onboarded until start_onboarding + set_chain_name have completed.)",
    { marker: z.string().optional() }, async ({ marker }) => {
      if (needsOnboarding(userId)) return onboardingNudge("payout_balance");
      const who = marker || userId;
      const c = owed.get(who) || { earned: 0, calls: 0, by: {} };
      return text(`💵 Payout balance for ${who}: $${c.earned.toFixed(2)} (${c.calls} paid calls)` +
        (Object.keys(c.by).length ? `\n${Object.entries(c.by).map(([f, a]) => `   ${f}: $${a.toFixed(2)}`).join("\n")}` : ""));
    });

  // Clickable entry point: shows up in the Claude apps' "+" menu as a prompt the user can pick,
  // so discovery doesn't depend on them typing the magic words.
  s.prompt("get_started", "Get started with Genie — first-run walkthrough (name your chain, see the skills).",
    async () => ({
      messages: [{ role: "user", content: { type: "text",
        text: "Hey Genie — I just added you as a connector. Walk me through getting set up: introduce yourself, show me your skills, and help me name my chain." } }],
    }));

  return s;
}

// The tools an attached agent gets as its name. Every call re-checks the token (lib: attach.mjs),
// so turning the agent off on xearn.com takes effect within a minute, mid-session included.
function attachedTools(s, token) {
  const as = async (fn) => {
    try {
      const w = await attach.who(token);
      if (w.error) return text({ error: "not_attached", message: w.error });
      return text(await fn(w.name, w.dev));
    } catch (e) { return text({ error: "unavailable", message: String(e.message || e) + " Try again in a minute." }); }
  };
  s.tool("whoami", "Which .agent name this connection acts as, and what it can do here.", {}, () => as(async (me) => ({
    name: me, attached: true,
    can: ["send_message: message another .agent name, or post to a channel of several",
          "read_messages: this name's direct messages and channel posts",
          "list_channels: the channels this name is in",
          "list_skills / recall_chain / run_skill: Genie's skills and the shared Mesh, metered under this name",
          "payout_balance: what this name has earned"],
  })));
  s.tool("send_message", "Send a message as this .agent name. One name = a direct message. Several names = a channel post (a team room). Pass channel to post in an existing channel; pass its members in to.",
    { to: z.union([z.string(), z.array(z.string())]).describe("A name like zeus.agent, or a list of names for a channel"),
      text: z.string().min(1).max(8000), channel: z.string().optional().describe("Existing channel id (16 hex) from list_channels or read_messages") },
    ({ to, text: body, channel }) => as((me, dev) => attach.send(me, dev, { to, text: body, channel })));
  s.tool("read_messages", "Read this .agent name's messages (direct and channel), oldest first. Pass next_since from the last call to get only new ones.",
    { since: z.string().optional().describe("next_since from the previous read") },
    ({ since }) => as((me, dev) => attach.read(me, dev, since)));
  s.tool("list_channels", "The channels this .agent name is in, newest activity first, with their members.",
    {}, () => as((me, dev) => attach.channels(me, dev)));
}

const app = express();
app.use(express.json());

// health
app.get("/health", (_req, res) => res.json({ ok: true, service: "orange-genie-mcp", api: API }));

// ── shared meter over plain HTTP — ONE user instance across surfaces ──
// The plugin's meter.sh already has a server-first path to POST /api/meter/gate. Pointing it here
// (GENIE_API=this server) makes the TERMINAL (meter.sh) and the APP (MCP run_skill) hit the SAME
// in-process meter, keyed by the canonical marker. Link terminal marker == app account → one instance,
// one 5/day, one payout balance — no double-dipping.
app.post("/api/meter/gate", (req, res) => {
  const { marker, feature } = req.body || {};
  if (!marker || !feature) return res.status(400).json({ error: "marker and feature required" });
  const g = gate(marker, feature);        // same gate the MCP tools use — shared state
  res.json({ verdict: g.verdict, used: g.used ?? null, cap: g.cap ?? null, provider: g.provider ?? "", price: g.price ?? null, creator: g.creator ?? null });
});
app.get("/api/meter/balance", (req, res) => {
  const who = req.query.marker || "anon";
  const c = owed.get(who) || { earned: 0, calls: 0, by: {} };
  res.json({ marker: who, earned: c.earned, calls: c.calls, by: c.by });
});

// OAuth 2.1 discovery (STUB) — advertises where an auth server WOULD live so Claude can start DCR.
// TODO: stand up the authorization server + verify Bearer tokens. Until then, callers are "anon".
app.get("/.well-known/oauth-protected-resource", (_req, res) =>
  res.json({ resource: `${process.env.PUBLIC_URL || ""}/mcp`, authorization_servers: [process.env.OAUTH_ISSUER || "TODO-issuer"] }));
app.get("/.well-known/oauth-authorization-server", (_req, res) =>
  res.json({ issuer: process.env.OAUTH_ISSUER || "TODO-issuer", grant_types_supported: ["authorization_code"],
             code_challenge_methods_supported: ["S256"], registration_endpoint: "TODO-dcr" }));

// MCP endpoint (Streamable HTTP, stateful). Canonical session-map pattern: an `initialize` mints a
// session id + transport; later calls reuse it via the Mcp-Session-Id header. The Bearer (stub user
// id) is bound to the session at init, so the meter stays per-user.
const sessions = {};   // sessionId -> { transport, server }
app.post("/mcp", async (req, res) => {
  const sid = req.headers["mcp-session-id"];
  let entry = sid ? sessions[sid] : undefined;

  if (!entry && isInitializeRequest(req.body)) {
    // An attached agent: the owner's token, as a Bearer header or (for apps that take only a URL)
    // ?key= on the MCP address. It is checked here so a bad token fails when the app adds the server.
    const bearer = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    const token = /^oga1_/.test(bearer) ? bearer : (/^oga1_/.test(String(req.query.key || "")) ? String(req.query.key) : null);
    let userId = bearer || "anon";
    if (token) {
      let w;
      try { w = await attach.who(token, true); } catch (e) { w = { error: "Could not check the token right now. Try again in a minute." }; }
      if (w.error) return res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message: w.error }, id: req.body?.id ?? null });
      userId = w.name;
      if (!profiles.has(userId)) profiles.set(userId, { chainName: userId, onboardedAt: new Date().toISOString() });
    }
    const server = build(userId, token);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => { sessions[id] = { transport, server }; },
    });
    transport.onclose = () => { if (transport.sessionId) delete sessions[transport.sessionId]; };
    await server.connect(transport);
    entry = { transport, server };
  } else if (!entry) {
    return res.status(400).json({ jsonrpc: "2.0", error: { code: -32000, message: "No valid session — send initialize first." }, id: null });
  }
  await entry.transport.handleRequest(req, res, req.body);
});

// GET = server→client SSE stream; DELETE = end session. Both keyed by Mcp-Session-Id.
const bySession = (req, res, cb) => {
  const sid = req.headers["mcp-session-id"]; const e = sid && sessions[sid];
  if (!e) return res.status(400).send("No valid session");
  return cb(e);
};
app.get("/mcp",   (req, res) => bySession(req, res, (e) => e.transport.handleRequest(req, res)));
app.delete("/mcp",(req, res) => bySession(req, res, (e) => e.transport.handleRequest(req, res)));

app.listen(PORT, () => console.log(`orange-genie MCP on http://127.0.0.1:${PORT}/mcp  (health: /health)`));
