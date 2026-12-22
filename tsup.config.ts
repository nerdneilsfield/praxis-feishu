import { readFileSync } from "node:fs";
import { defineConfig } from "tsup";

// npm run build 在包根目录执行，package.json 就在 cwd。
const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };

export default defineConfig({
  // 入口是带 shebang 的 cli.ts 与 telegram-cli.ts，输出 dist/cli.js 与 dist/telegram-cli.js。
  entry: { cli: "cli.ts", "telegram-cli": "telegram-cli.ts" },
  format: ["esm"],
  target: "node22",
  platform: "node",
  clean: true,
  // 运行时依赖不打进包里，交给安装方。
  external: [
    "@larksuite/channel",
    "zod",
    "grammy",
    "@grammyjs/auto-retry",
    "https-proxy-agent",
    "socks-proxy-agent",
  ],
  define: { __CLI_VERSION__: JSON.stringify(pkg.version) },
});
