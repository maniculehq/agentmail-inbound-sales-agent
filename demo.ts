import { Database } from "bun:sqlite";
import { Webhook } from "svix";
import { z } from "zod";
import { openCRM } from "./crm";
import { webhook } from "./events";

const inbox = "sales@example.com";
const crm = openCRM(new Database(":memory:"), inbox);
crm.expect("maya@example.org", "Maya", "Orbit");
const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
const receive = webhook(secret, crm.ingest);
const inquiry = {
  inbox_id: inbox,
  thread_id: "demo",
  message_id: "<demo@example.org>",
  from: "Maya <maya@example.org>",
  to: [inbox],
  headers: { From: "maya@example.org" },
  labels: ["received"],
  text: "Could we get a demo of SSO for 80 users?",
};
for (const message of [
  inquiry,
  { ...inquiry, message_id: "<response@example.org>", text: "Tuesday morning Pacific works for us." },
]) {
  const raw = JSON.stringify({ event_type: "message.received", message });
  const now = new Date();
  const id = crypto.randomUUID();
  const response = await receive(
    new Request("http://localhost/events", {
      method: "POST",
      body: raw,
      headers: {
        "svix-id": id,
        "svix-timestamp": String(Math.floor(now.getTime() / 1000)),
        "svix-signature": new Webhook(secret).sign(id, now, raw),
      },
    }),
  );
  if (!response.ok) throw Error(`Webhook failed (${response.status})`);
  const lead = z
    .object({
      op: z.string(),
      state: z.string(),
      notes: z.string(),
      body: z.string(),
      stopped: z.string().nullable(),
    })
    .parse(crm.list()[0]);
  if (lead.state === "pending") {
    console.log(message.text, "\n", lead.notes, "\n\n", lead.body);
    console.log("\nSimulating local reviewer approval of", lead.op);
    crm.approve(lead.op);
    await crm.dispatch(
      lead.op,
      async () => inquiry,
      async ({ address }) => {
        console.log("Simulated reply to", address);
        return "simulated";
      },
    );
    console.log("Open review reminders", crm.reminders());
  } else {
    console.log(message.text, "\nCRM after", lead.stopped, crm.list());
  }
}
