import { Webhook } from "svix";
import { z } from "zod";

export const email = z.email().toLowerCase();
const recipient = z.string().transform(mailbox).pipe(email);
const id = z.string().min(1);
const envelope = z.object({ inbox_id: id, thread_id: id, message_id: id });
export const messageSchema = envelope.extend({
  from: id,
  to: z.array(id),
  cc: z.array(id).nullish(),
  bcc: z.array(id).nullish(),
  reply_to: z.array(id).nullish(),
  in_reply_to: id.nullish(),
  references: z.array(id).nullish(),
  headers: z.record(z.string(), z.string()).nullish(),
  labels: z.array(id),
  subject: z.string().nullish(),
  text: z.string().nullish(),
});
export const eventSchema = z.discriminatedUnion("event_type", [
  z.object({ event_type: z.literal("message.received"), message: messageSchema }),
  z.object({
    event_type: z.literal("message.bounced"),
    bounce: envelope.extend({
      recipients: z.array(z.object({ address: recipient })).min(1),
    }),
  }),
  z.object({
    event_type: z.literal("message.complained"),
    complaint: envelope.extend({
      recipients: z.array(recipient).min(1),
    }),
  }),
]);
export type SalesEvent = z.infer<typeof eventSchema>;

export function webhook(secret: string, save: (event: SalesEvent) => void) {
  const verifier = new Webhook(secret);
  return async (request: Request) => {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/events")
      return new Response(null, { status: 404 });
    let event: SalesEvent;
    try {
      const raw = Buffer.from(await request.arrayBuffer());
      verifier.verify(raw, Object.fromEntries(request.headers));
      event = eventSchema.parse(JSON.parse(raw.toString("utf8")));
    } catch {
      return new Response(null, { status: 400 });
    }
    try {
      save(event);
      return new Response(null, { status: 204 });
    } catch {
      return new Response(null, { status: 503 });
    }
  };
}

// Accept only bare addresses or simple display names with one mailbox.
export function mailbox(value: string) {
  const address = /^(?:"[^"<>\r\n]*"\s*|[^"<>,;@\r\n]*)<([^<>]+)>$/.exec(value)?.[1] ?? value;
  return email.safeParse(address.trim()).data;
}
