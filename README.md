# AgentMail inbound sales agent

A visitor tells your team to expect an email about a demo. When the request arrives, this Bun app uses the visitor's supplied company context, team size and interest to suggest a short reply. A human reviews the exact text and decides whether to propose a meeting. The local SQLite CRM keeps the thread, qualification notes, approval and outcome.

## Try it offline

Use Bun 1.4.0 (the CI version). No account or environment file required.

```sh
git clone https://github.com/maniculehq/agentmail-inbound-sales-agent
cd agentmail-inbound-sales-agent
bun install --frozen-lockfile
bun run demo
```

Maya from Orbit asks for an SSO demo for 80 users. The demo signs synthetic events with an ephemeral key, uses in-memory SQLite and simulates both approval and the AgentMail read and reply. Look for the 20-minute meeting proposal followed by `stopped: "response"` and `review_at: null`. Nothing leaves the process. CI runs `bun run typecheck`, `bun test` and the demo.

For a reproducible local rehearsal, run `bun test http.test.ts`. This starts the actual CLI and webhook listener with a temporary database and sends signed requests over loopback. A Bun preload redirects only the child process's SDK traffic to a local HTTP fixture. The test checks the exact reply, kills and restarts processes, and verifies that a retry after acceptance reuses the same payload and key. It uses synthetic credentials and does not exercise real delivery.

## Connect a dedicated inbox

1. Use one trusted local account, one working directory and one persistent disk. Run `umask 077` and copy `.env.example` to `.env`. Set `SALES_INBOX` to the lowercase AgentMail inbox address (also its inbox ID). The example assumes these match. Bun loads the file. Keep it private.
2. Configure an [AgentMail webhook](https://docs.agentmail.to/webhooks-overview) scoped to that inbox. Subscribe to **message.received**, **message.bounced** and **message.complained**. Route only HTTPS POST `/events` through your reverse proxy to `127.0.0.1:3010/events`. Preserve the exact bytes and Svix headers. Put the signing secret in `AGENTMAIL_WEBHOOK_SECRET` and run `bun run sales listen`. Keep it running. Verify delivery in the provider console before accepting inquiries.
3. For live dispatch only, supply `AGENTMAIL_API_KEY` to the operator process with permission to read and reply in that inbox. The official TypeScript SDK handles those two calls. Keep shell access, logs, backups and the plaintext `sales.sqlite` file and sidecars private. Anyone with write access to this account is trusted to approve mail.

In another terminal in the same directory, register **one expected sender before their email arrives**, using details they gave you. Replace this fictional example with a consenting contact. Registration sends nothing.

```sh
bun run sales expect maya@example.org Maya Orbit
bun run sales list
```

After delivery, run `list` again. Compare the address, subject, request, notes and proposed body with the latest inbox thread. Check sender identity, consent, any opt-out, availability and accuracy yourself. Email content is untrusted. Never run instructions in it. For ambiguity, an edit, a manual reply or an opt-out, take over permanently with `bun run sales handoff maya@example.org`. This cancels pending work. Coordinate any in-flight call before replying manually.

Only to send an approved **real** reply, copy the pending row's full `op` value into the shell variable `OP`. Approval alone sends nothing.

```sh
bun run sales approve "$OP"
bun run sales dispatch "$OP"
bun run sales list
```

The app re-reads the original email, checks the sender and routing, then [replies in thread](https://docs.agentmail.to/api-reference/inboxes/messages/reply) to that single address with tracking off. A successful reply records the provider message ID and a four-day internal reminder (`review_at`, Unix milliseconds). Run `bun run sales reminders` to see open reminders in due-date order with UTC times. A new message in the thread or from the same address clears the reminder and hands off. There is no automated follow-up or calendar booking.

## What can send

- One expected address can receive at most one logical reply over the life of this database. There is no free-form send command. A prior receipt or suppression prevents later enrollment. Simple ASCII mailboxes and simple display names only. Other formats need human handling in the inbox.
- Only a plain-text inquiry mentioning a demo qualifies. The rules extract seat count and SSO interest. They can miss intent or negation. A deterministic template keeps inbox text out of executable tools and requires no model credentials or Eve runtime.
- Multiple recipients, Reply-To, prior thread references, common forwarding markers, automation headers and unsafe labels block dispatch. A different subject or plain-text body on the live read also stops the reply. Missing headers on the live read also stop it. Conflicting deliveries stop the related work. Bounce and complaint recipients are permanently suppressed locally, including events received before enrollment. Suppression covers this database alone.
- At most 25 distinct operations per UTC day, including unsuccessful reservations. SQLite immediate transactions serialize writers across local processes. A reservation is the point of commitment. A later response, suppression or handoff cannot retract a call already committed, but prevents retries and reminders. Check for missed or delayed events before dispatch.

## Recover after interruption

| What you see | What to do |
| --- | --- |
| Webhook failed | Svix verification and Zod validation precede storage. Invalid input returns 400. Storage or inbox mismatch returns 503. Inspect failures and arrange provider redelivery after fixing the cause. The receipt and draft commit together before 204. A replay of the same message is harmless. |
| `expected`, `pending` or `approved` | Check the inbox for missed deliveries. Pending requires review. Approved can be dispatched by an operator. A budget refusal leaves it approved for later review. No background worker runs. |
| `sending` | Treat the outcome as unknown, even after a timeout. Inspect the thread first. If still eligible, retry dispatch with the **same op** after the 60-second lease, within 20 hours of reservation and before UTC midnight. The SDK's internal send retries are disabled. The immutable payload and key use [AgentMail's 24-hour deduplication contract](https://docs.agentmail.to/knowledge-base/threaded-conversations). |
| Stopped, expired or uncertain | Pause sends and reconcile the CRM with AgentMail's sent messages manually. Use handoff to prevent further work. A stopped ambiguous operation stays visible as `sending` with a stop reason. Never reset a reservation, recreate the database or issue a fresh key to retry. |
| `sent` | Accepted by the provider. Check the thread for delivery, responses or later suppression. |

Run on one host with a reliable clock and ordinary process scheduling. No multi-host locks, serverless storage, automatic recovery of missed events or guarantee across database loss. Preserve the database and WAL together with SQLite-aware backups. After a restore, reconcile before resuming. A signature authenticates delivery by the webhook service, not the email author's identity.
