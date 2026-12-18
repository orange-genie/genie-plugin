// Proper MCP client test (uses the SDK client — does the initialize+initialized handshake correctly,
// which the raw-curl harness did not). Proves: 4 tools, per-user daily meter, per-user isolation.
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
const verdict = (r) => { const t = JSON.parse(r.content[0].text); return `${t.verdict} ${t.used ?? ""}${t.cap ? "/" + t.cap : ""}`; };

const bob = await connect("bob");
console.log("tools:", (await bob.listTools()).tools.map(t => t.name).join(", "));
process.stdout.write("bob video-genie x6: ");
for (let i = 0; i < 6; i++) process.stdout.write(verdict(await bob.callTool({ name: "run_skill", arguments: { name: "video-genie" } })) + "  ");
console.log();
const alice = await connect("alice");
console.log("alice (own session):", verdict(await alice.callTool({ name: "run_skill", arguments: { name: "video-genie" } })));
const ls = JSON.parse((await bob.callTool({ name: "list_skills", arguments: {} })).content[0].text);
console.log(`list_skills: ${ls.skills.length} skills, take_rate ${ls.take_rate}`);
await bob.close(); await alice.close();
