import { createHash } from "node:crypto";
import { z } from "zod";
import type { Config } from "./config.js";

// Part of both the live namespace and import reuse identity.
export const normalization = "pmk-index/5";
export const idSchema = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);
export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export const cost = (s: string) => Buffer.byteLength(s, "utf8");
export const short = (s: string, n: number) =>
  Array.from(s.slice(0, n))
    .slice(0, n)
    .join("")
    .replace(/[\uD800-\uDBFF]$/u, "");

// Only user-configured, case-sensitive exclusions. No content classification.
export const excluded = (s: string, c: Config) => c.exclude.some((term) => s.includes(term));
export const normalize = (s: string) => s.replaceAll("\0", "\\0").toWellFormed();
export const clean = (s: string, c: Config) => (excluded(s, c) ? "[excluded]" : normalize(s));
