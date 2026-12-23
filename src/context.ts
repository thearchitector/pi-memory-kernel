import {
  buildSessionProjection,
  type ContextWithSystemEvent,
  type ExtensionContext,
  estimateTokens,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { cost, hash } from "./text.js";

type Messages = ContextWithSystemEvent["messages"];

// Pi estimates visible content (including tools and images), not result.details,
// usage receipts, signatures or base64 data in the serialized session. Pad its
// chars/4 fallback for dense text, non-ASCII content and message framing.
function estimate(messages: Messages) {
  let total = 0;
  for (const message of messages) {
    let extra = 0;
    const pad = (s: string) => {
      extra += cost(s) - s.length;
    };
    if ("content" in message) {
      const content = message.content;
      if (typeof content === "string") pad(content);
      else if (Array.isArray(content))
        for (const b of content) {
          if (b.type === "text") pad(b.text);
          else if (b.type === "toolCall") pad(JSON.stringify(b.arguments));
        }
    } else if ("summary" in message) pad(message.summary);
    else if (message.role === "bashExecution") pad(message.output);
    total += 8 + Math.ceil(estimateTokens(message) * 1.2) + extra;
  }
  return total;
}

// Exact whole text only. Do not guess which parts of a summary or tool
// argument are visible, inspect hidden reasoning or retain native content.
export function nativeDigests(messages: Messages) {
  const digests = new Set<string>();
  let remaining = 65536;
  for (const m of messages.slice(-64).reverse()) {
    if (m.role === "compactionSummary" && m.summary.length <= remaining && cost(m.summary) <= remaining) {
      // Do not match isolated fragments of an unrelated multi-part entry.
      digests.add(hash(m.summary));
      remaining -= cost(m.summary);
      continue;
    }
    if (m.role !== "toolResult" && m.role !== "custom" && m.role !== "assistant") continue;
    const content = m.content;
    const text =
      typeof content === "string"
        ? content
        : content.length === 1 && content[0].type === "text"
          ? content[0].text
          : undefined;
    if (!text || text.length > 3072) continue;
    const bytes = cost(text);
    if (bytes > 3072 || bytes > remaining) continue;
    remaining -= bytes;
    // A repeated assistant claim is not a substitute for a tool receipt.
    digests.add(`${m.role}:${hash(text)}`);
  }
  return digests;
}

export function contextEstimate(ctx: ExtensionContext, messages: Messages) {
  const usage = ctx.getContextUsage?.();
  const window = ctx.model?.contextWindow ?? 0;
  // Usage may include an older injection. Never subtract an assumed token
  // saving. Pi invalidates pre-edit/pre-compaction provider usage itself.
  const piTokens = usage?.tokens ?? null;
  const rendered = estimate(messages);
  const unmanaged =
    piTokens !== null && (!Number.isFinite(piTokens) || piTokens < 0)
      ? Infinity
      : 1024 + Math.ceil(Math.max(rendered, piTokens ?? 0));
  return { contextWindow: Math.min(window, usage?.contextWindow ?? window), piTokens, unmanaged };
}

export function keptEstimate(entries: SessionEntry[], kept: string, system: string, tools: unknown) {
  // Usage before compaction includes the very prefix that is being dropped.
  const suffix = new Set(entries.slice(entries.findIndex((x) => x.id === kept)).map((x) => x.id));
  const messages = buildSessionProjection(entries).entries.flatMap(({ sourceEntry, messages }) =>
    suffix.has(sourceEntry.id) && sourceEntry.type !== "compaction" ? messages : [],
  );
  return 1024 + estimate(messages) + Math.ceil((cost(system) + cost(JSON.stringify(tools))) / 3);
}
