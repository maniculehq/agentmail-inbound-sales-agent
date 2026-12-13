import { AgentMailClient } from "agentmail";
import { Database } from "bun:sqlite";
import { z } from "zod";
import { openCRM } from "./crm";
import { email, webhook } from "./events";

const inbox = email.parse(process.env.SALES_INBOX);
const crm = openCRM(new Database("sales.sqlite"), inbox);
const [command, arg = "", name = "", company = ""] = Bun.argv.slice(2);

switch (command) {
  case "listen": {
    const secret = z.string().min(1).parse(process.env.AGENTMAIL_WEBHOOK_SECRET);
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: Bun.argv.includes("--ephemeral") ? 0 : 3010,
      fetch: webhook(secret, crm.ingest),
    });
    console.log(new URL("/events", server.url).href);
    break;
  }
  case "expect":
    crm.expect(arg, name, company);
    break;
  case "list":
    console.log(JSON.stringify(crm.list(), null, 2));
    break;
  case "reminders":
    console.log(JSON.stringify(crm.reminders(), null, 2));
    break;
  case "approve":
    crm.approve(arg);
    break;
  case "handoff":
    crm.handoff(arg);
    break;
  case "dispatch": {
    const apiKey = z.string().min(1).parse(process.env.AGENTMAIL_API_KEY);
    const client = new AgentMailClient({ apiKey });
    await crm.dispatch(
      arg,
      async (parent) => {
        const m = await client.inboxes.messages.get(inbox, parent);
        return {
          ...m,
          inbox_id: m.inboxId,
          thread_id: m.threadId,
          message_id: m.messageId,
          reply_to: m.replyTo,
          in_reply_to: m.inReplyTo,
        };
      },
      async ({ parent, address, body, key }) => {
        const result = await client.inboxes.messages.reply(
          inbox,
          parent,
          {
            to: [address],
            replyAll: false,
            text: body,
            trackOpens: false,
          },
          { idempotencyKey: key, maxRetries: 0, timeoutInSeconds: 20 },
        );
        return result.messageId;
      },
    );
    break;
  }
  default:
    throw Error("Choose listen, expect, list, reminders, approve, dispatch or handoff");
}
