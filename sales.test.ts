import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { Webhook } from "svix";
import { z } from "zod";
import { openCRM } from "./crm";
import { eventSchema, webhook, type SalesEvent } from "./events";

const inbox = "sales@example.com";
const address = "maya@example.org";
const envelope = { inbox_id: inbox, thread_id: "t", message_id: "m" };
const message = {
  ...envelope,
  from: address,
  to: [inbox],
  headers: { From: "maya@example.org" },
  labels: [],
  text: "Demo for 50 seats",
};
const inquiry = { event_type: "message.received", message } satisfies SalesEvent;
const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
const key = z.object({ op: z.string() });
const read = async () => message;
const accepted = async () => "outbound";

function signed(event: SalesEvent, tamper = false) {
  const raw = JSON.stringify(event);
  const now = new Date();
  const id = crypto.randomUUID();
  return new Request("https://example.com/events", {
    method: "POST",
    body: tamper ? raw + " " : raw,
    headers: {
      "svix-id": id,
      "svix-timestamp": String(Math.floor(now.getTime() / 1000)),
      "svix-signature": new Webhook(secret).sign(id, now, raw),
    },
  });
}

function fixture() {
  const db = new Database(":memory:");
  const crm = openCRM(db, inbox);
  crm.expect(address, "Maya", "Orbit");
  crm.ingest(inquiry);
  const { op } = key.parse(crm.list()[0]);
  return { db, crm, op };
}

test("changing even whitespace invalidates the signature", async () => {
  const crm = openCRM(new Database(":memory:"), inbox);
  crm.expect(address, "Maya", "Orbit");
  expect((await webhook(secret, crm.ingest)(signed(inquiry, true))).status).toBe(400);
  expect(crm.list()[0]).toMatchObject({ state: "expected" });
});

test("receipt rolls back with failed enqueue and redelivery survives restart", async () => {
  const dir = mkdtempSync(tmpdir() + "/sales-");
  try {
    const path = dir + "/test.sqlite";
    const db = new Database(path);
    const crm = openCRM(db, inbox);
    crm.expect(address, "Maya", "Orbit");
    db.exec(`CREATE TRIGGER crash BEFORE UPDATE OF op ON leads
      BEGIN SELECT RAISE(ABORT, 'crash'); END`);
    const post = webhook(secret, crm.ingest);
    expect((await post(signed(inquiry))).status).toBe(503);
    expect(db.query("SELECT * FROM receipts").all()).toHaveLength(0);
    db.exec("DROP TRIGGER crash");
    expect((await post(signed(inquiry))).status).toBe(204);
    const pending = key.parse(crm.list()[0]);
    db.close();
    const reopened = new Database(path);
    const recovered = openCRM(reopened, inbox);
    recovered.ingest(inquiry);
    expect(recovered.list()).toMatchObject([{ ...pending, state: "pending", stopped: null }]);
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent deliveries from separate processes enqueue one draft", async () => {
  const dir = mkdtempSync(tmpdir() + "/sales-");
  const path = dir + "/test.sqlite";
  const db = new Database(path);
  try {
    const crm = openCRM(db, inbox);
    crm.expect(address, "Maya", "Orbit");
    const code = `import {openCRM} from "./crm"; import {Database} from "bun:sqlite";
      const worker = openCRM(new Database(${JSON.stringify(path)}), "${inbox}");
      console.log("ready");
      await Bun.stdin.text();
      worker.ingest(${JSON.stringify(inquiry)});`;
    const workers = Array.from({ length: 4 }, () =>
      Bun.spawn([process.execPath, "-e", code], { stdin: "pipe", stdout: "pipe", stderr: "inherit" }),
    );
    const ready = await Promise.all(workers.map((worker) => worker.stdout.getReader().read()));
    for (const worker of workers) worker.stdin.end();
    const exits = await Promise.all(workers.map((worker) => worker.exited));
    expect(ready.map((chunk) => new TextDecoder().decode(chunk.value).trim())).toEqual([
      "ready",
      "ready",
      "ready",
      "ready",
    ]);
    expect(exits).toEqual([0, 0, 0, 0]);
    expect(db.query("SELECT * FROM receipts").all()).toHaveLength(1);
    expect(crm.list()).toMatchObject([{ state: "pending", stopped: null }]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const event of [
  {
    event_type: "message.bounced",
    bounce: { ...envelope, thread_id: "other", recipients: [{ address }] },
  },
  {
    event_type: "message.complained",
    complaint: { ...envelope, thread_id: "other", recipients: [address] },
  },
] satisfies SalesEvent[]) {
  test(`${event.event_type} from another thread stops an approved send`, async () => {
    const { crm, op } = fixture();
    crm.approve(op);
    const post = webhook(secret, crm.ingest);
    expect((await post(signed(event, true))).status).toBe(400);
    expect(crm.list()[0]).toMatchObject({ state: "approved" });
    expect((await post(signed(event))).status).toBe(204);
    expect(crm.list()[0]).toMatchObject({ stopped: event.event_type });
    await expect(crm.dispatch(op, read, accepted)).rejects.toThrow("Unavailable");
  });
}

test("only explicit approval of this draft grants one reply", async () => {
  const { crm, op } = fixture();
  expect(() => crm.approve("other")).toThrow("No matching");
  await expect(crm.dispatch(op, read, accepted)).rejects.toThrow("Unavailable");
  crm.approve(op);
  const first = crm.dispatch(op, read, accepted);
  await expect(crm.dispatch(op, read, accepted)).rejects.toThrow("Unavailable");
  await first;
  expect(crm.list()[0]).toMatchObject({ sent_id: "outbound" });
  await expect(crm.dispatch(op, read, accepted)).rejects.toThrow("Unavailable");
});

test("provider accepted before SQLite completion fails, retry uses identical key and body", async () => {
  const { db, crm, op } = fixture();
  crm.approve(op);
  const deliveries = new Map<string, string>();
  db.exec(`CREATE TRIGGER crash BEFORE UPDATE OF sent_id ON leads
    BEGIN SELECT RAISE(ABORT, 'crash'); END`);
  await expect(
    crm.dispatch(op, read, async (reply) => {
      deliveries.set(reply.key, JSON.stringify(reply));
      return "sent";
    }),
  ).rejects.toThrow("crash");
  expect(crm.list()[0]).toMatchObject({ state: "sending", sent_id: null });
  db.exec("DROP TRIGGER crash; UPDATE leads SET lease=0");
  await openCRM(db, inbox).dispatch(op, read, async (reply) => {
    expect(deliveries.get(reply.key)).toBe(JSON.stringify(reply));
    return "sent";
  });
  expect(crm.list()[0]).toMatchObject({ state: "sent", sent_id: "sent" });
});

test("expired retry window stays visible for manual reconciliation", async () => {
  const { db, crm, op } = fixture();
  crm.approve(op);
  await expect(
    crm.dispatch(op, read, async () => {
      throw Error("timeout");
    }),
  ).rejects.toThrow("timeout");
  db.exec("UPDATE leads SET lease=0, first_attempt=0");
  await expect(crm.dispatch(op, read, accepted)).rejects.toThrow("reconciliation");
  expect(crm.list()[0]).toMatchObject({ state: "sending" });
});

for (const change of [
  { reply_to: ["other@example.org"] },
  { headers: { "rEpLy-To": "other@example.org" } },
  { cc: ["other@example.org"] },
  { to: ["other@example.org"] },
  { headers: { "Auto-Submitted": "auto-replied" } },
  { text: "Please cancel the demo" },
]) {
  test(`manual review for ${JSON.stringify(change)}`, () => {
    const crm = openCRM(new Database(":memory:"), inbox);
    crm.expect(address, "Maya", "Orbit");
    crm.ingest(eventSchema.parse({ ...inquiry, message: { ...message, ...change } }));
    expect(crm.list()[0]).toMatchObject({ op: null, stopped: "manual review" });
  });
}

test("a changed recipient invalidates approval at dispatch", async () => {
  const { db, crm, op } = fixture();
  crm.approve(op);
  db.exec("UPDATE leads SET address='other@example.org'");
  await expect(crm.dispatch(op, read, accepted)).rejects.toThrow("Draft changed");
});

test("conflicting replay with Reply-To cancels approval", async () => {
  const { crm, op } = fixture();
  crm.approve(op);
  crm.ingest({ ...inquiry, message: { ...message, reply_to: ["other@example.org"] } });
  await expect(crm.dispatch(op, read, accepted)).rejects.toThrow("Unavailable");
});

test("a human can take over after approval", async () => {
  const { crm, op } = fixture();
  crm.approve(op);
  crm.handoff(address);
  await expect(crm.dispatch(op, read, accepted)).rejects.toThrow("Unavailable");
});

test("response from a different sender in thread cancels scheduled review", async () => {
  const { crm, op } = fixture();
  crm.approve(op);
  await crm.dispatch(op, read, accepted);
  expect(crm.list()[0]).toMatchObject({ review_at: expect.any(Number) });
  crm.ingest({ ...inquiry, message: { ...message, from: "other@example.org", message_id: "new" } });
  expect(crm.list()[0]).toMatchObject({ review_at: null, stopped: "response" });
});

test("one remaining daily reservation admits one of two competing operations", async () => {
  const crm = openCRM(new Database(":memory:"), inbox);
  const fetchParent = async (parent: string) => ({
    ...message,
    message_id: parent,
    thread_id: parent,
    from: `user${parent}@example.org`,
  });
  const keys = Array.from({ length: 26 }, (_, i) => {
    const from = `user${i}@example.org`;
    crm.expect(from, "Maya", "Orbit");
    crm.ingest({
      ...inquiry,
      message: { ...message, from, thread_id: String(i), message_id: String(i) },
    });
    const { op } = key.parse(
      crm.list().find((row) => z.object({ address: z.string() }).parse(row).address === from),
    );
    crm.approve(op);
    return op;
  });
  await Promise.all(keys.slice(0, 24).map((op) => crm.dispatch(op, fetchParent, accepted)));
  const results = await Promise.allSettled(
    keys.slice(24).map((op) => crm.dispatch(op, fetchParent, accepted)),
  );
  expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
  expect(results[1]).toMatchObject({ reason: { message: "Daily budget exhausted" } });
});

test("a demo from an unexpected address cannot be approved retroactively", () => {
  const crm = openCRM(new Database(":memory:"), inbox);
  crm.ingest(inquiry);
  expect(crm.list()).toHaveLength(0);
  expect(() => crm.expect(address, "Maya", "Orbit")).toThrow("Not eligible");
});

test("response during provider call wins over reminder creation", async () => {
  const { crm, op } = fixture();
  crm.approve(op);
  await crm.dispatch(op, read, async () => {
    crm.ingest({ ...inquiry, message: { ...message, message_id: "next" } });
    return "sent";
  });
  expect(crm.list()[0]).toMatchObject({ state: "sent", stopped: "response", review_at: null });
});

test("a new thread from the same person cancels a pending approval", () => {
  const { crm, op } = fixture();
  crm.ingest({ ...inquiry, message: { ...message, thread_id: "new", message_id: "next" } });
  expect(crm.list()[0]).toMatchObject({ state: "cancelled", stopped: "response" });
  expect(() => crm.approve(op)).toThrow("No matching");
});

test("new Reply-To on the fetched parent revokes an existing approval", async () => {
  const { crm, op } = fixture();
  crm.approve(op);
  const changed = async () => ({ ...message, reply_to: ["other@example.org"] });
  await expect(crm.dispatch(op, changed, accepted)).rejects.toThrow("Check the original");
  expect(crm.list()[0]).toMatchObject({ stopped: "routing changed" });
});

test("handoff during provider read prevents reservation", async () => {
  const { crm, op } = fixture();
  crm.approve(op);
  await expect(
    crm.dispatch(
      op,
      async () => {
        crm.handoff(address);
        return message;
      },
      accepted,
    ),
  ).rejects.toThrow("Unavailable");
  expect(crm.list()[0]).toMatchObject({ state: "cancelled", first_attempt: null });
});

for (const change of [
  { subject: "Fwd: demo request" },
  { text: "Please opt out of demo messages" },
  { text: "I don’t want a demo" },
  { headers: { "Resent-To": inbox } },
]) {
  test(`do not queue ${JSON.stringify(change)}`, () => {
    const crm = openCRM(new Database(":memory:"), inbox);
    crm.expect(address, "Maya", "Orbit");
    crm.ingest(eventSchema.parse({ ...inquiry, message: { ...message, ...change } }));
    expect(crm.list()[0]).toMatchObject({ state: "cancelled", op: null });
  });
}

test("a quoted display name on a new thread still cancels the reminder", async () => {
  const { crm, op } = fixture();
  crm.approve(op);
  await crm.dispatch(op, read, accepted);
  expect(crm.list()[0]).toMatchObject({ review_at: expect.any(Number) });
  crm.ingest({
    ...inquiry,
    message: {
      ...message,
      from: '"Lee, Maya" <maya@example.org>',
      message_id: "response",
      thread_id: "another",
    },
  });
  expect(crm.list()[0]).toMatchObject({ review_at: null, stopped: "response" });
});

for (const change of [
  { cc: ["other@example.org"] },
  { bcc: ["other@example.org"] },
  { from: "someone@example.org" },
  { to: [inbox, "other@example.org"] },
  { subject: "Fwd: Sales" },
  { headers: { Cc: "other@example.org" } },
  { headers: { Bcc: "other@example.org" } },
  { text: "Cancel the demo" },
  { headers: { "Reply-To": "other@example.org" } },
  { headers: { "Auto-Submitted": "auto-replied" } },
]) {
  test(`live read revokes approval for ${JSON.stringify(change)}`, async () => {
    const { crm, op } = fixture();
    crm.approve(op);
    await expect(crm.dispatch(op, async () => ({ ...message, ...change }), accepted)).rejects.toThrow(
      "Check the original email",
    );
    expect(crm.list()[0]).toMatchObject({ stopped: "routing changed", first_attempt: null });
  });
}

test("recipient names on complaints suppress all recipients before registration", async () => {
  const crm = openCRM(new Database(":memory:"), inbox);
  const event = {
    event_type: "message.complained",
    complaint: {
      ...envelope,
      recipients: ["Maya <maya@example.org>", "leon@example.org"],
    },
  } satisfies SalesEvent;
  const post = webhook(secret, crm.ingest);
  expect((await post(signed(event))).status).toBe(204);
  expect((await post(signed(event))).status).toBe(204);
  expect(() => crm.expect(address, "Maya", "Orbit")).toThrow("Not eligible");
  expect(() => crm.expect("leon@example.org", "Leon", "Orbit")).toThrow("Not eligible");
});

test("corruption of the approved reply cannot silently change retry bytes", async () => {
  const { db, crm, op } = fixture();
  crm.approve(op);
  await expect(
    crm.dispatch(op, read, async () => {
      throw Error("interrupted");
    }),
  ).rejects.toThrow("interrupted");
  db.exec("UPDATE leads SET body='other body', lease=0");
  await expect(crm.dispatch(op, read, accepted)).rejects.toThrow("Draft changed");
});
