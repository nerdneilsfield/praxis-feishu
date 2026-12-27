// 用当前 praxis 二进制的 `daemon schema` 生成 server/rpc-types.ts。
// PRAXIS 指向二进制；缺省是 PATH 上的 praxis。
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { compile, type JSONSchema } from "json-schema-to-typescript";

const bin = process.env.PRAXIS ?? "praxis";
const raw = execFileSync(bin, ["daemon", "schema"], {
  encoding: "utf8",
  maxBuffer: 32 * 1024 * 1024,
});
const doc = JSON.parse(raw) as { protocol: number; $defs?: unknown };
if (!Number.isInteger(doc.protocol)) throw new Error("praxis daemon schema has no protocol version");
if (doc.$defs === undefined) {
  throw new Error("praxis daemon schema has no $defs");
}

/** json-schema-to-typescript 读 draft-07 的 definitions。schema 原文是 2020-12 的 $defs。 */
function rewrite(value: unknown): unknown {
  if (typeof value === "string") return value.replaceAll("#/$defs/", "#/definitions/");
  if (Array.isArray(value)) return value.map(rewrite);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      out[key === "$defs" ? "definitions" : key] = rewrite(child);
    }
    return out;
  }
  return value;
}

const root = {
  $schema: "http://json-schema.org/draft-07/schema#",
  type: "object",
  additionalProperties: false,
  properties: {},
  definitions: rewrite(doc.$defs),
} as JSONSchema;

const ts = await compile(root, "RpcDocument", {
  unreachableDefinitions: true,
  format: false,
  bannerComment:
    "/* Generated from `praxis daemon schema` by scripts/generate-rpc-types.ts. Do not edit. */\n",
  additionalProperties: false,
});

const out = new URL("../server/rpc-types.ts", import.meta.url);
writeFileSync(out, `${ts.trimEnd()}\n\nexport const PROTOCOL_VERSION = ${doc.protocol} as const;\n`.replace(/[ \t]+$/gm, ""));
console.log(`wrote ${out.pathname}`);
