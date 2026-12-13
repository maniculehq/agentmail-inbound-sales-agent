import { z } from "zod";

const field = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[\p{L}\p{N} &.'-]+$/u);
export const context = z.object({ name: field, company: field });
export type Contact = z.infer<typeof context>;

export function qualify(request: string, { name, company }: Contact) {
  if (
    !/\bdemo\b/i.test(request) ||
    /\b(stop|unsubscribe|cancel|remove|no|not|never|don['’]t|opt[ -]?out|decline)\b/i.test(request)
  )
    return null;
  const seats = /\b([1-9]\d{0,4}) (?:users|seats|people)\b/i.exec(request)?.[1];
  const topic = /\bSSO\b/i.test(request) ? "single sign-on" : "your workflow";
  const fit = seats ? `${seats} seats` : "team size unknown";
  const scope = seats ? ` for ${seats} people` : "";
  return {
    notes: `${company} · demo · ${fit} · ${topic}`,
    text: `Hi ${name},\n\nThanks for asking about a demo for ${company}. Could we spend 20 minutes on ${topic}${scope}? What times and time zone work for you next week?\n\nSales team`,
  };
}
