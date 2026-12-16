import { createHash } from "node:crypto";
import { z } from "zod";
import type { Config } from "./config.js";
export const idSchema = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);
export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export const cost = (s: string) => Buffer.byteLength(s, "utf8");
export const short = (s: string, n: number) =>
  Array.from(s.slice(0, n))
    .slice(0, n)
    .join("")
    .replace(/[\uD800-\uDBFF]$/u, "");
export function clean(s: string, c: Config) {
  if (c.exclude.some((t) => s.includes(t))) return "[excluded]";
  return s
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
      "[redacted]",
    )
    .replace(/(\b[a-z][\w+.-]{0,31}:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1[redacted]@")
    .replace(/([?&](?:sig|signature|key|access_token|x-amz-signature)=)[^&\s"']+/gi, "$1[redacted]")
    .replace(
      /(?:Bearer\s+|sk-|gh[pousr]_|AKIA)[\w./+=-]{8,}|(?:api[_-]?key|password|token|secret)["']?\s*[:=]\s*["']?[^\s"',;]+/gi,
      "[redacted]",
    )
    .replaceAll("\0", "\\0")
    .toWellFormed();
}
