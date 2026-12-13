import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { z } from "zod";
import { context, qualify } from "./draft";
import { email, mailbox, messageSchema, type SalesEvent } from "./events";

const operation = z.object({
  address: email,
  thread: z.string(),
  parent: z.string(),
  body: z.string(),
});
export type Reply = z.infer<typeof operation> & { key: string };

function fingerprint(inbox: string, reply: z.infer<typeof operation>) {
  return createHash("sha256")
    .update(JSON.stringify([inbox, reply.address, reply.thread, reply.parent, reply.body]))
    .digest("hex");
}

function singleRecipient(m: z.infer<typeof messageSchema>, inbox: string) {
  return (
    m.to.length === 1 &&
    mailbox(m.to[0] ?? "") === inbox &&
    !m.cc?.length &&
    !m.bcc?.length &&
    !m.reply_to?.length &&
    !m.in_reply_to &&
    !/^\s*(?:fwd?|re)\s*:/i.test(m.subject ?? "") &&
    !/^-{2,}\s*(?:forwarded message|original message)\b/im.test(m.text ?? "") &&
    !m.labels.some((label) => /^(spam|blocked|unauthenticated)$/i.test(label)) &&
    !m.references?.length &&
    !Object.keys(m.headers ?? {}).some((h) =>
      /^(cc|bcc|resent-.+|auto-submitted|reply-to|precedence|list-id|in-reply-to|references)$/i.test(h),
    )
  );
}

export function openCRM(db: Database, inbox: string) {
  inbox = email.parse(inbox);
  db.exec(`
    PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY, inbox TEXT);
    CREATE TABLE IF NOT EXISTS receipts (message TEXT PRIMARY KEY, thread TEXT, sender TEXT, digest TEXT);
    CREATE INDEX IF NOT EXISTS by_thread ON receipts(thread);
    CREATE INDEX IF NOT EXISTS by_sender ON receipts(sender);
    CREATE TABLE IF NOT EXISTS suppressed (address TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS leads (
      address TEXT PRIMARY KEY, name TEXT, company TEXT, thread TEXT, parent TEXT,
      subject TEXT, request TEXT, notes TEXT, body TEXT, op TEXT UNIQUE,
      state TEXT DEFAULT 'expected', stopped TEXT, first_attempt INTEGER,
      lease INTEGER, sent_id TEXT, review_at INTEGER
    );
  `);
  db.run("INSERT OR IGNORE INTO settings VALUES (1, ?)", [inbox]);
  if (!db.query("SELECT 1 FROM settings WHERE inbox=?").get(inbox))
    throw Error("Use one database per inbox");

  const stop = db.query(`UPDATE leads SET stopped=coalesce(stopped, ?), review_at=NULL,
    state=CASE WHEN state IN ('expected','pending','approved') THEN 'cancelled' ELSE state END
    WHERE address=? OR thread=?`);

  return {
    list: () => db.query("SELECT * FROM leads").all(),

    reminders: () =>
      db
        .query(
          `SELECT address, company, thread, notes, datetime(review_at / 1000, 'unixepoch') AS due_utc
        FROM leads WHERE review_at IS NOT NULL AND stopped IS NULL ORDER BY review_at`,
        )
        .all(),

    expect: db.transaction((address: string, name: string, company: string) => {
      address = email.parse(address);
      const contact = context.parse({ name, company });
      if (
        address === inbox ||
        db.query("SELECT 1 FROM suppressed WHERE address=?").get(address) ||
        db.query("SELECT 1 FROM receipts WHERE sender=?").get(address)
      )
        throw Error("Not eligible for a new inquiry");
      db.run("INSERT INTO leads(address,name,company) VALUES (?,?,?)", [
        address,
        contact.name,
        contact.company,
      ]);
    }).immediate,

    ingest: db.transaction((event: SalesEvent) => {
      if (event.event_type !== "message.received") {
        const report = "bounce" in event ? event.bounce : event.complaint;
        if (report.inbox_id !== inbox) throw Error("Wrong inbox");
        for (const item of report.recipients) {
          const address = typeof item === "string" ? item : item.address;
          db.run("INSERT OR IGNORE INTO suppressed VALUES (?)", [address]);
          stop.run(event.event_type, address, report.thread_id);
        }
        return;
      }

      const m = event.message;
      if (m.inbox_id !== inbox) throw Error("Wrong inbox");
      const address = mailbox(m.from) ?? null;
      const prior = db
        .query("SELECT 1 FROM receipts WHERE thread=? OR sender=?")
        .get(m.thread_id, address);
      const digest = createHash("sha256").update(JSON.stringify(m)).digest("hex");
      const inserted = db.run("INSERT OR IGNORE INTO receipts VALUES (?,?,?,?)", [
        m.message_id,
        m.thread_id,
        address,
        digest,
      ]);
      if (!inserted.changes) {
        const conflict = db
          .query("SELECT thread FROM receipts WHERE message=? AND digest<>?")
          .get(m.message_id, digest);
        if (conflict) {
          stop.run("conflicting receipt", null, z.object({ thread: z.string() }).parse(conflict).thread);
          stop.run("conflicting receipt", address, m.thread_id);
        }
        return;
      }
      if (prior || !address) {
        stop.run("response", address, m.thread_id);
        return;
      }

      const row = db.query("SELECT * FROM leads WHERE address=? AND state='expected'").get(address);
      if (!row) return;
      const request = m.text ?? "";
      const subject = m.subject ?? "";
      const draft = request.trim() && qualify(subject + "\n" + request, context.parse(row));
      db.run("UPDATE leads SET thread=?, parent=?, subject=?, request=? WHERE address=?", [
        m.thread_id,
        m.message_id,
        subject,
        request,
        address,
      ]);
      if (!singleRecipient(m, inbox) || !draft) {
        stop.run("manual review", address, m.thread_id);
        return;
      }
      const key = fingerprint(inbox, {
        address,
        thread: m.thread_id,
        parent: m.message_id,
        body: draft.text,
      });
      db.run("UPDATE leads SET state='pending', notes=?, body=?, op=? WHERE address=?", [
        draft.notes,
        draft.text,
        key,
        address,
      ]);
    }).immediate,

    approve(key: string) {
      const result = db.run(
        `UPDATE leads SET state='approved'
        WHERE op=? AND state='pending' AND stopped IS NULL`,
        [key],
      );
      if (!result.changes) throw Error("No matching pending draft");
    },

    handoff(address: string) {
      if (!stop.run("human handoff", email.parse(address), null).changes) throw Error("Unknown contact");
    },

    async dispatch(
      key: string,
      read: (parent: string) => Promise<unknown>,
      send: (reply: Reply) => Promise<string>,
    ) {
      const candidate = db
        .query(
          `SELECT * FROM leads WHERE op=? AND stopped IS NULL
        AND state IN ('approved','sending')`,
        )
        .get(key);
      if (!candidate) throw Error("Unavailable");
      const original = operation.extend({ subject: z.string(), request: z.string() }).parse(candidate);
      if (fingerprint(inbox, original) !== key) throw Error("Draft changed");
      const latest = messageSchema.parse(await read(original.parent));
      if (
        latest.inbox_id !== inbox ||
        latest.message_id !== original.parent ||
        latest.thread_id !== original.thread ||
        mailbox(latest.from) !== original.address ||
        (latest.subject ?? "") !== original.subject ||
        latest.text !== original.request ||
        !latest.headers ||
        !singleRecipient(latest, inbox)
      ) {
        stop.run("routing changed", original.address, original.thread);
        throw Error("Check the original email with a human");
      }

      // Commit the reservation before the network call. Retries reuse that slot.
      const reply = db
        .transaction(() => {
          const now = Date.now();
          const midnight = Math.floor(now / 86_400_000) * 86_400_000;
          const row = db
            .query(
              `SELECT * FROM leads WHERE op=? AND stopped IS NULL
          AND address NOT IN (SELECT address FROM suppressed)
          AND (state='approved' OR (state='sending' AND lease<=?
            AND first_attempt>=? AND first_attempt>?))`,
            )
            .get(key, now, midnight, now - 20 * 3_600_000);
          if (!row) throw Error("Unavailable, leased or needs reconciliation");
          const data = operation.parse(row);
          if (fingerprint(inbox, data) !== key) throw Error("Draft changed");
          const reserved = db.run(
            `UPDATE leads SET state='sending', lease=?,
          first_attempt=coalesce(first_attempt, ?) WHERE op=? AND
          (first_attempt IS NOT NULL OR
           (SELECT count(*) FROM leads WHERE first_attempt>=?) < 25)`,
            [now + 60_000, now, key, midnight],
          );
          if (!reserved.changes) throw Error("Daily budget exhausted");
          return { ...data, key };
        })
        .immediate();

      const sent = z
        .string()
        .min(1)
        .parse(await send(reply));
      db.run(
        `UPDATE leads SET state='sent', sent_id=?, lease=NULL,
        review_at=CASE WHEN stopped IS NULL THEN ? END
        WHERE op=? AND state='sending'`,
        [sent, Date.now() + 4 * 86_400_000, key],
      );
    },
  };
}
