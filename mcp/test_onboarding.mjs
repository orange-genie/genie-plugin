// Onboarding flow test — proves the walkthrough wiring end to end.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const ENDPOINT = process.env.URL || "http://127.0.0.1:8788/mcp";
async function connect(user) {
  const c = new Client({ name: "test", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(ENDPOINT), {
    requestInit: { headers: { Authorization: `Bearer ${user}` } },
  }));
  return c;
}
const parse = (r) => { try { return JSON.parse(r.content[0].text); } catch { return r.content[0].text; } };
const ok = (label, cond) => console.log(`${cond ? "PASS" : "FAIL"}  ${label}`);

const bob = await connect("bob");

// 1. server instructions reach the client
const instr = bob.getInstructions?.();
ok("instructions delivered", typeof instr === "string" && instr.includes("start_onboarding"));

// 2. tools list includes onboarding pair
const tools = (await bob.listTools()).tools.map(t => t.name);
console.log("   tools:", tools.join(", "));
ok("onboarding tools present", tools.includes("start_onboarding") && tools.includes("set_chain_name"));

// 3. get_started prompt exposed
const prompts = (await bob.listPrompts()).prompts.map(p => p.name);
ok("get_started prompt present", prompts.includes("get_started"));

// 4. gated tools bounce before onboarding
ok("run_skill gated", parse(await bob.callTool({ name: "run_skill", arguments: { name: "video-genie" } })).error === "user_not_onboarded");
ok("recall_chain gated", parse(await bob.callTool({ name: "recall_chain", arguments: { query: "video" } })).error === "user_not_onboarded");
ok("payout_balance gated", parse(await bob.callTool({ name: "payout_balance", arguments: {} })).error === "user_not_onboarded");

// 5. walkthrough: start_onboarding → set_chain_name
const ob = parse(await bob.callTool({ name: "start_onboarding", arguments: {} }));
ok("start_onboarding returns script + skills", !!ob.welcome_script && Array.isArray(ob.skills) && ob.skills.length > 0);
const done = parse(await bob.callTool({ name: "set_chain_name", arguments: { chain_name: "  Wild Orange  " } }));
ok("set_chain_name completes (trimmed)", done.status === "onboarded" && done.chain_name === "Wild Orange");

// 6. gate lifts after onboarding; meter still works
const rs = parse(await bob.callTool({ name: "run_skill", arguments: { name: "video-genie" } }));
ok("run_skill allowed after onboarding", rs.verdict === "ALLOW" && rs.used === 1);

// 7. re-running onboarding is idempotent
const again = parse(await bob.callTool({ name: "start_onboarding", arguments: {} }));
ok("start_onboarding idempotent", again.status === "already_onboarded" && again.chain_name === "Wild Orange");

// 8. a different user still gets onboarded fresh
const alice = await connect("alice");
ok("alice still gated", parse(await alice.callTool({ name: "run_skill", arguments: { name: "video-genie" } })).error === "user_not_onboarded");

await bob.close(); await alice.close();
