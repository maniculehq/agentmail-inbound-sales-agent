import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { Webhook } from "svix";
import { z } from "zod";

// Run the CLI from an empty directory. Only the remote AgentMail service is substituted.
const cwd = mkdtempSync(tmpdir() + "/inbound-http-");
const inbox = "demos@example.com";
const secret = "whsec_" + Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
const stamp = new Date().toISOString();
const message = {
  inbox_id: inbox,
  thread_id: "thread-1",
  message_id: "<web+1@example.org>",
  timestamp: stamp,
  created_at: stamp,
  updated_at: stamp,
  size: 840,
  labels: ["received"],
  from: '"Lee, Maya" <maya@example.org>',
  to: ["Demos <demos@example.com>"],
  subject: "Can we book a demo?",
  text: "We're evaluating SSO for 80 users. Is next week possible?",
  headers: { From: "maya@example.org", To: inbox },
};
const received = { type: "event", event_id: "event-1", event_type: "message.received", message };
const lead = z.object({
  op: z.string().regex(/^[a-f0-9]{64}$/),
  body: z.string(),
  notes: z.string(),
  state: z.string(),
});
const parents = new Map<string, unknown>();
const posts: { path: string; key: string | null; raw: string }[] = [];
const reads: string[] = [];
const deliveries = new Map<string, string>();
const accepted = Promise.withResolvers<void>();
const finish = Promise.withResolvers<void>();
const api = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const path = decodeURIComponent(new URL(req.url).pathname);
    if (req.headers.get("authorization") !== "Bearer local-fixture")
      return new Response(null, { status: 401 });
    if (req.method === "GET" && parents.has(path)) {
      reads.push(path);
      return Response.json(parents.get(path));
    }
    if (req.method !== "POST" || !path.endsWith("/reply") || !parents.has(path.slice(0, -6)))
      return new Response(null, { status: 404 });
    const raw = await req.text();
    const key = req.headers.get("idempotency-key");
    posts.push({ path, key, raw });
    if (!key || (deliveries.has(key) && deliveries.get(key) !== raw))
      return new Response(null, { status: 409 });
    const duplicate = deliveries.has(key);
    deliveries.set(key, raw);
    if (path.includes("crash@") && !duplicate) {
      accepted.resolve();
      await finish.promise;
    }
    return Response.json({ message_id: "<sent@example.com>", thread_id: "thread-1" });
  },
});

function launch(...args: string[]) {
  return Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "--preload",
      cwd + "/local.js",
      import.meta.dir + "/sales.ts",
      ...args,
    ],
    {
      cwd,
      env: { SALES_INBOX: inbox, AGENTMAIL_WEBHOOK_SECRET: secret, AGENTMAIL_API_KEY: "local-fixture" },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
}

async function cli(...args: string[]) {
  const child = launch(...args);
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) throw Error(err);
  return out;
}

async function findDraft(address: string) {
  const rows = z
    .array(z.object({ address: z.email() }).passthrough())
    .parse(JSON.parse(await cli("list")));
  return lead.parse(rows.find((row) => row.address === address));
}

let endpoint: string;
let listener: ReturnType<typeof launch>;
async function start() {
  listener = launch("listen", "--ephemeral");
  const line = await listener.stdout.getReader().read();
  endpoint = z
    .string()
    .regex(/^http:\/\/127\.0\.0\.1:\d+\/events$/)
    .parse(new TextDecoder().decode(line.value).trim());
}

async function post(event: unknown, tamper = false) {
  const raw = JSON.stringify(event);
  const now = new Date(),
    id = crypto.randomUUID();
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "svix-id": id,
      "svix-timestamp": String(Math.floor(now.getTime() / 1000)),
      "svix-signature": new Webhook(secret).sign(id, now, raw),
    },
    body: raw + (tamper ? " " : ""),
  });
  return res.status;
}

beforeAll(async () => {
  // Keep the SDK's HTTP paths, serialization and headers. Redirect transport only.
  await Bun.write(
    cwd + "/local.js",
    `
    const localFetch = globalThis.fetch;
    globalThis.fetch = (url, init) => {
      const {origin, pathname, search} = new URL(url);
      if(origin !== "https://api.agentmail.to") throw Error("Unexpected SDK origin");
      return localFetch("http://127.0.0.1:${api.port}" + pathname + search, {...init, redirect:"error"});
    };`,
  );
  await start();
});

afterAll(async () => {
  finish.resolve();
  listener?.kill();
  await listener?.exited;
  api.stop(true);
  rmSync(cwd, { recursive: true, force: true });
});

test("signed inquiry survives restart, requires approval, replies once and cancels review on response", async () => {
  const path = `/v0/inboxes/${inbox}/messages/${message.message_id}`;
  parents.set(path, message);
  const offset = posts.length,
    fetched = reads.length;
  await cli("expect", "maya@example.org", "Maya", "Orbit");
  expect(await post(received, true)).toBe(400);
  expect(JSON.parse(await cli("list"))).toContainEqual(
    expect.objectContaining({ address: "maya@example.org", state: "expected" }),
  );
  expect(await Promise.all([post(received), post(received)])).toEqual([204, 204]);
  listener.kill("SIGKILL");
  await listener.exited;
  await start();
  expect(await post(received)).toBe(204);
  const draft = await findDraft("maya@example.org");
  expect(draft.state).toBe("pending");
  expect(draft.notes).toBe("Orbit · demo · 80 seats · single sign-on");
  expect(draft.body).toContain("Hi Maya,");
  expect(draft.body).toContain("demo for Orbit");
  expect(draft.body).toContain("20 minutes on single sign-on for 80 people");
  await expect(cli("dispatch", draft.op)).rejects.toThrow("Unavailable");
  await cli("approve", draft.op);
  expect(reads).toHaveLength(fetched);
  expect(posts).toHaveLength(offset);
  const attempts = await Promise.allSettled([cli("dispatch", draft.op), cli("dispatch", draft.op)]);
  expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(1);
  expect(reads).toContain(path);
  expect(posts.slice(offset)).toEqual([
    { path: path + "/reply", key: draft.op, raw: expect.any(String) },
  ]);
  expect(JSON.parse(posts[offset]?.raw ?? "")).toEqual({
    to: ["maya@example.org"],
    reply_all: false,
    text: draft.body,
    track_opens: false,
  });
  expect(JSON.parse(await cli("list"))).toContainEqual(
    expect.objectContaining({ op: draft.op, state: "sent", sent_id: "<sent@example.com>" }),
  );
  expect(JSON.parse(await cli("reminders"))).toContainEqual(
    expect.objectContaining({ address: "maya@example.org", due_utc: expect.any(String) }),
  );
  expect(
    await post({
      ...received,
      event_id: "event-2",
      message: { ...message, message_id: "<next@example.org>", text: "Tuesday works!" },
    }),
  ).toBe(204);
  expect(JSON.parse(await cli("reminders"))).not.toContainEqual(
    expect.objectContaining({ address: "maya@example.org" }),
  );
  expect(JSON.parse(await cli("list"))).toContainEqual(
    expect.objectContaining({ op: draft.op, stopped: "response" }),
  );
}, 15000);

test("killing the dispatch process after acceptance replays identical HTTP bytes and key", async () => {
  const parent = {
    ...message,
    from: "alex@example.org",
    thread_id: "thread-2",
    message_id: "<crash@example.org>",
  };
  const path = `/v0/inboxes/${inbox}/messages/${parent.message_id}`;
  parents.set(path, parent);
  await cli("expect", parent.from, "Alex", "Pine");
  expect(await post({ ...received, event_id: "crash", message: parent })).toBe(204);
  const { op } = await findDraft(parent.from);
  const before = deliveries.size;
  await cli("approve", op);
  const child = launch("dispatch", op);
  try {
    await Promise.race([
      accepted.promise,
      child.exited.then(async () => {
        throw Error(await new Response(child.stderr).text());
      }),
    ]);
    child.kill("SIGKILL");
    await child.exited;
  } finally {
    finish.resolve();
  }
  const db = new Database(cwd + "/sales.sqlite");
  expect(db.query("SELECT state,sent_id FROM leads WHERE op=?").get(op)).toEqual({
    state: "sending",
    sent_id: null,
  });
  await expect(cli("dispatch", op)).rejects.toThrow("leased");
  db.run("UPDATE leads SET lease=0 WHERE op=?", [op]);
  db.close();
  await cli("dispatch", op);
  const requests = posts.filter((p) => p.path === path + "/reply");
  expect(requests).toHaveLength(2);
  expect(requests[0]?.key).toBe(op);
  expect(requests[1]).toEqual(requests[0]);
  expect(deliveries.size).toBe(before + 1);
  expect(JSON.parse(await cli("list"))).toContainEqual(
    expect.objectContaining({ op, state: "sent", sent_id: "<sent@example.com>" }),
  );
}, 15000);

for (const kind of ["bounced", "complained"]) {
  test(`signed ${kind} without message data prevents SDK reads and replies`, async () => {
    const from = kind + "@example.org";
    const parent = { ...message, from, thread_id: kind, message_id: "<" + from + ">" };
    parents.set(`/v0/inboxes/${inbox}/messages/${parent.message_id}`, parent);
    await cli("expect", from, "Sam", "Orbit");
    expect(await post({ ...received, event_id: kind, message: parent })).toBe(204);
    const { op } = await findDraft(from);
    await cli("approve", op);
    const report = { inbox_id: inbox, thread_id: "other", message_id: "<report@example.org>" };
    const event =
      kind === "bounced"
        ? {
            event_type: "message.bounced",
            bounce: { ...report, recipients: [{ address: from, status: "bounced" }] },
          }
        : { event_type: "message.complained", complaint: { ...report, recipients: [from] } };
    expect(await post(event)).toBe(204);
    expect(await post(event)).toBe(204);
    const before = [reads.length, posts.length];
    await expect(cli("dispatch", op)).rejects.toThrow("Unavailable");
    expect([reads.length, posts.length]).toEqual(before);
    expect(JSON.parse(await cli("list"))).toContainEqual(
      expect.objectContaining({ op, stopped: event.event_type, state: "cancelled" }),
    );
  });
}

test("SDK maps newly added reply_to and cancels before POST", async () => {
  const from = "route@example.org";
  const parent = { ...message, from, thread_id: "route", message_id: "<route@example.org>" };
  const path = `/v0/inboxes/${inbox}/messages/${parent.message_id}`;
  parents.set(path, { ...parent, reply_to: ["elsewhere@example.org"] });
  await cli("expect", from, "Isa", "Orbit");
  expect(await post({ ...received, event_id: "route", message: parent })).toBe(204);
  const { op } = await findDraft(from);
  await cli("approve", op);
  const before = posts.length;
  await expect(cli("dispatch", op)).rejects.toThrow("Check the original email");
  expect(reads).toContain(path);
  expect(posts).toHaveLength(before);
  expect(JSON.parse(await cli("list"))).toContainEqual(
    expect.objectContaining({ op, stopped: "routing changed" }),
  );
});
