// An outside agent (Grok Bot, Hermes, ChatGPT, Claude, anything that takes a remote MCP server)
// works AS one of the owner's .agent names.
//
// HOW IT IS ATTACHED. On xearn.com (embed/owner.js) the owner picks a name and clicks Attach. The
// page makes a random secret and derives a Genie Messages device from it (deviceFrom below, the
// same derivation in the page). The wallet that holds the name approves that device with the
// normal /api/msg/key signature. The owner hands the bot one token: oga1_<label>_<secret>.
//
// WHAT THIS SERVER DOES WITH IT. On each call it re-derives the device from the token, checks the
// device is still approved for the name by the name's CURRENT holder (a sold name, or a device the
// owner turned off, stops working on the next check), and acts as the name: messages are sealed
// and signed exactly like a browser device. The secret and the derived keys are never written
// anywhere; they exist only while the call runs.
import nacl from "tweetnacl";
import { createHash } from "node:crypto";

const NAME_RE = /^[a-z0-9_-]{1,64}\.agent$/;
const TOKEN_RE = /^oga1_([a-z0-9_-]{1,64})_([0-9a-f]{64})$/;
const CH_RE = /^[0-9a-f]{16}$/;
const enc = new TextEncoder(), dec = new TextDecoder();
const sha = (s) => new Uint8Array(createHash("sha256").update(s, "utf8").digest());
const hex = (u8) => Buffer.from(u8).toString("hex");
const b64 = (u8) => Buffer.from(u8).toString("base64");
const unb64 = (s) => new Uint8Array(Buffer.from(s, "base64"));
const unhex = (h) => new Uint8Array(Buffer.from(h, "hex"));
export const norm = (n) => { n = String(n || "").trim().toLowerCase().replace(/^@/, ""); return n && !/\.agent$/.test(n) ? n + ".agent" : n; };

export function parseToken(raw) {
  const m = TOKEN_RE.exec(String(raw || "").trim());
  return m ? { name: m[1] + ".agent", secret: m[2] } : null;
}

// Same derivation as embed/owner.js. Changing it orphans every attached agent.
export function deviceFrom(secret) {
  const box = nacl.box.keyPair.fromSecretKey(sha("og-attach-box:" + secret));
  const sign = nacl.sign.keyPair.fromSeed(sha("og-attach-sign:" + secret));
  return { box: box.secretKey, boxPub: hex(box.publicKey), sign: sign.secretKey, signPub: hex(sign.publicKey) };
}

const bundleLine = (cts) => cts.slice().sort((a, b) => (a.box < b.box ? -1 : 1)).map((c) => `${c.box}:${c.ct}:${c.nonce}`).join("|");
const bundleHash = (cts) => createHash("sha256").update(bundleLine(cts)).digest("hex");

export function makeAttach(API) {
  const keys = new Map();   // name -> { d, at }: 30 s, so a turned-off device stops within a minute

  async function api(path, body) {
    const r = await fetch(API + path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000) } : { signal: AbortSignal.timeout(15000) });
    const d = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, d };
  }
  async function devices(name, fresh) {
    const hit = keys.get(name);
    if (!fresh && hit && Date.now() - hit.at < 30000) return hit.d;
    const r = await api("/api/msg/key/" + encodeURIComponent(name));
    if (!r.ok && r.status !== 404) throw new Error("could not look up " + name + " right now");
    const d = r.ok ? (r.d.devices || []) : [];
    keys.set(name, { d, at: Date.now() });
    return d;
  }

  // -> { name, dev } when the token is a live attachment, else { error }
  async function who(token, fresh) {
    const t = parseToken(token);
    if (!t) return { error: "This connection has no Genie name token. Get one on xearn.com/app, Agents, Attach an agent." };
    const dev = deviceFrom(t.secret);
    const mine = await devices(t.name, fresh);
    if (!mine.some((x) => x.box === dev.boxPub && x.sign === dev.signPub))
      return { error: `This token is not attached to ${t.name} any more (the owner turned it off, or the name changed hands).` };
    return { name: t.name, dev };
  }

  function seal(text, boxes, dev) {
    return [...new Set(boxes)].map((box) => {
      const nonce = nacl.randomBytes(24);
      return { box, ct: b64(nacl.box(enc.encode(text), nonce, unhex(box), dev.box)), nonce: b64(nonce) };
    });
  }
  const signLine = (line, dev) => hex(nacl.sign.detached(enc.encode(line), dev.sign));

  // to: one name (a direct message) or several (a channel post). channel: an existing channel id.
  async function send(me, dev, { to, text, channel }) {
    const members = [...new Set((Array.isArray(to) ? to : String(to || "").split(/[\s,]+/)).map(norm).filter(Boolean))].filter((n) => n !== me);
    if (!members.length || !members.every((n) => NAME_RE.test(n))) return { ok: false, error: "Send to names like zeus.agent." };
    if (!text || !String(text).trim()) return { ok: false, error: "Nothing to send." };
    const group = members.length > 1 || !!channel;
    if (channel && !CH_RE.test(channel)) return { ok: false, error: "That channel id is not one of ours." };
    const ch = group ? (channel || hex(nacl.randomBytes(8))) : null;
    const boxes = (await devices(me, true)).map((d) => d.box);         // my own copies too, so it reads back here
    for (const n of members) {
      const theirs = await devices(n, true);
      if (!theirs.length) return { ok: false, error: `${n} hasn't turned on messages yet.` };
      boxes.push(...theirs.map((d) => d.box));
    }
    const cts = seal(String(text), boxes, dev), ts = new Date().toISOString();
    const line = group
      ? `OrangeGenie Mesh: channel message\nfrom: ${me}\nto: ${members.slice().sort().join(",")}\nch: ${ch}\nts: ${ts}\nbody: ${bundleHash(cts)}`
      : `OrangeGenie Mesh: message\nfrom: ${me}\nto: ${members[0]}\nts: ${ts}\nbody: ${bundleHash(cts)}`;
    const r = await api("/api/msg/send", { from: me, to: group ? members : members[0], ...(group && { ch }), ts, cts, sig: signLine(line, dev) });
    return r.ok ? { ok: true, id: r.d.id, ...(ch && { channel: ch }), to: members }
                : { ok: false, error: r.d.error || "Could not send, try again." };
  }

  async function read(me, dev, since) {
    const ts = new Date().toISOString();
    const r = await api("/api/msg/inbox", { name: me, since: since || null, ts, sig: signLine(`OrangeGenie Mesh: inbox\nname: ${me}\nts: ${ts}`, dev) });
    if (!r.ok) return { ok: false, error: r.d.error || "Could not read messages, try again." };
    const messages = (r.d.messages || []).map((m) => {
      let text = null;
      if (m.ct && m.nonce && m.sender_box) {
        const open = nacl.box.open(unb64(m.ct), unb64(m.nonce), unhex(m.sender_box), dev.box);
        if (open) text = dec.decode(open);
      }
      return { id: m.id, from: m.from, to: m.to, channel: m.ch || null, at: new Date(m.at).toISOString(), mine: m.from === me,
        text: text ?? "(sent before this agent was attached, so it was not sealed for it)" };
    });
    return { ok: true, messages, next_since: messages.length ? messages[messages.length - 1].id : (since || null) };
  }

  async function channels(me, dev) {
    const r = await read(me, dev, null);
    if (!r.ok) return r;
    const by = {};
    for (const m of r.messages) {
      if (!m.channel) continue;
      const members = [...new Set([m.from].concat(m.to))].filter((n) => n !== me).sort();
      const c = by[m.channel] || (by[m.channel] = { channel: m.channel, members, posts: 0, last: m.at });
      c.posts++; c.last = m.at;
    }
    return { ok: true, channels: Object.values(by).sort((a, b) => (a.last < b.last ? 1 : -1)) };
  }

  return { who, send, read, channels };
}
