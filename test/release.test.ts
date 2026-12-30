import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { resolveBridgeRoute, resolveInvokedName } from "../bridge-cli.js";

// 发版只在推 v* 标签时由工作流执行，本地跑不了真实发布：这里对着工作流文件核对规则。
// 不引入 YAML 库：工作流是手写的固定缩进，按步骤切开就够用。

const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
const homebrewCaskScript = readFileSync(new URL("../scripts/homebrew-cask.sh", import.meta.url), "utf8");
const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  engines?: { bun?: string };
};

/** 工作流的每一步（以 `- name:`、`- uses:` 或 `- run:` 开始的那一段）。 */
function steps(): string[] {
  const out: string[] = [];
  let inStep = false;
  for (const line of workflow.split("\n")) {
    if (/^ {6}- (name|uses|run):/.test(line)) {
      out.push(`${line}\n`);
      inStep = true;
      continue;
    }
    if (inStep) {
      if (/^\S|^ {0,5}\S/.test(line)) {
        inStep = false;
      } else {
        out[out.length - 1] += `${line}\n`;
      }
    }
  }
  return out;
}

/** 执行 `gh release create` 的那一步（按命令所在行找）。 */
const releaseStep = (): string => {
  const found = steps().filter((step) => step.includes("gh release create"));
  expect(found).toHaveLength(1);
  return found[0]!;
};

/** 更新 Homebrew Cask 的那一步。 */
const homebrewStep = (): string => {
  const found = steps().filter((step) => step.includes("scripts/homebrew-cask.sh"));
  expect(found).toHaveLength(1);
  return found[0]!;
};

describe("release workflow", () => {
  test("标签去掉 v 必须等于 package.json 的 version：工作流里那条比较就是这个规则", () => {
    expect(workflow).toMatch(/tag="\$\{GITHUB_REF_NAME#v\}"/);
    const check = steps().find((step) => step.includes("does not match package.json version"));
    expect(check).toBeDefined();
    // 版本号来自 package.json，比较不等就 exit 1。
    expect(check).toMatch(/bun -e "console\.log\(require\('\.\/package\.json'\)\.version\)"/);
    expect(check).toContain("exit 1");
  });

  test("版本号带 -（预发布）时传 --prerelease，否则不传：工作流里那条 bun -e 就是这个规则", () => {
    const expression = /bun -e "([^"]*includes\('-'\)[^"]*)"/.exec(releaseStep())?.[1];
    expect(expression).toBeDefined();
    // 在一个临时目录里原样执行这条表达式，只换 package.json 的版本号。
    const dir = mkdtempSync(join(tmpdir(), "praxis-feishu-release-"));
    try {
      const flagFor = (version: string): string => {
        writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "x", version }));
        return execFileSync("bun", ["-e", expression!], { cwd: dir, encoding: "utf8" }).trim();
      };
      expect(flagFor("0.4.0")).toBe("");
      expect(flagFor("1.2.3")).toBe("");
      expect(flagFor("0.5.0-rc.1")).toBe("--prerelease");
      expect(flagFor("1.0.0-beta.2")).toBe("--prerelease");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(releaseStep()).toContain("--prerelease");
  });

  test("纯 Bun 构建：固定 Bun 1.4.5 与 engines.bun，无 Node.js / npm / Windows 产物", () => {
    expect(packageJson.engines?.bun).toBe(">=1.3.13");
    const setupBunSteps = steps().filter((step) => step.includes("oven-sh/setup-bun@v2"));
    expect(setupBunSteps.length).toBeGreaterThanOrEqual(2);
    for (const step of setupBunSteps) {
      expect(step).toContain('bun-version: "1.4.5"');
    }
    expect(workflow).toContain("bun install --frozen-lockfile");
    expect(workflow).not.toMatch(/^\s*(?:run:\s*)?bun (?:run typecheck|test)\b/m);
    expect(workflow).not.toMatch(/setup-node|npm install|npm pack|npm publish|praxis-feishu\.tgz|\.zip/);
    expect(workflow).not.toMatch(/NODE_AUTH_TOKEN|NPM_TOKEN|id-token|--provenance/);
  });

  test("Linux 与 macOS 原生并行矩阵构建、签名校验、冒烟测试并生成 SHA256SUMS 发布", () => {
    expect(workflow).toContain("os: ubuntu-latest");
    expect(workflow).toContain("os: macos-latest");
    expect(workflow).toContain("os: ubuntu-24.04-arm");
    expect(workflow.match(/^ +target: .+$/gm)?.map((line) => line.trim())).toEqual([
      "target: linux-x64",
      "target: linux-arm64",
      "target: darwin-arm64",
    ]);
    expect(workflow).toContain("name: praxis-bridge-${{ matrix.target }}");
    expect(workflow).not.toMatch(/darwin-x64|macos-x86_64/);
    expect(workflow).toContain("./scripts/package-aot.sh");
    expect(workflow).toContain("codesign -vvv --verify");
    expect(workflow).toContain("praxis-bridge");
    expect(workflow).toContain("praxis-feishu");
    expect(workflow).toContain("praxis-telegram");

    const step = releaseStep();
    expect(step).toContain("dist-aot/praxis-bridge-*.tar.gz");
    expect(step).toContain("test ${#aot_assets[@]} -eq 3");
    expect(step).toContain("cd dist-aot && sha256sum praxis-bridge-*.tar.gz");
    expect(step).toContain("SHA256SUMS");
    expect(step).toContain("GH_TOKEN: ${{ github.token }}");
  });

  test("稳定版直接复用发布任务输出的 SHA256SUMS，仅用 TAP_GITHUB_TOKEN 更新 nerdneilsfield/homebrew-apps", () => {
    expect(workflow).toContain("homebrew:");
    expect(workflow).toContain('if: "!contains(github.ref_name, \'-\')"');
    const step = homebrewStep();
    expect(step).toContain("TAP_GITHUB_TOKEN");
    expect(step).toContain("SUMS: ${{ needs.release.outputs.sums }}");
    expect(releaseStep()).toContain("cat SHA256SUMS");
    expect(step).not.toContain("gh release download");
    expect(step).toContain("nerdneilsfield/homebrew-apps");
    expect(step).toContain('./scripts/homebrew-cask.sh "$version" SHA256SUMS > tap/Casks/praxis-bridge.rb');
    expect(step).toContain("git add Casks/praxis-bridge.rb");
  });

  test("homebrew-cask.sh 对整个 staged 目录移除 com.apple.quarantine（包含 wrapper 脚本）", () => {
    expect(homebrewCaskScript).toContain(
      'run "/usr/bin/xattr", args: ["-dr", "com.apple.quarantine", "{{staged_path}}/praxis-bridge-#{version}"]',
    );
    expect(homebrewCaskScript).not.toContain("{{staged_path}}/praxis-bridge-#{version}/praxis-bridge");
  });

  test("bridge-cli 忽略虚拟 /$bunfs/ 路径回退到 execPath，并按子命令或调用名正确分流", () => {
    expect(resolveInvokedName("/$bunfs/root/praxis-bridge", "/usr/local/bin/praxis-feishu")).toBe("praxis-feishu");
    expect(resolveInvokedName("$bunfs/root/bridge-cli.js", "/opt/bin/praxis-telegram")).toBe("praxis-telegram");
    expect(resolveInvokedName("C:/$bunfs/root/praxis-bridge.exe", "/tmp/praxis-bridge")).toBe("praxis-bridge");
    expect(resolveInvokedName(undefined, "/opt/homebrew/bin/praxis-bridge")).toBe("praxis-bridge");
    expect(resolveInvokedName("/usr/local/bin/praxis-feishu", "/usr/local/bin/bun")).toBe("praxis-feishu");

    expect(resolveBridgeRoute(["feishu", "--help"], "praxis-bridge")).toEqual({ kind: "feishu", args: ["--help"] });
    expect(resolveBridgeRoute(["telegram", "--env-file", "a.env"], "praxis-bridge")).toEqual({
      kind: "telegram",
      args: ["--env-file", "a.env"],
    });
    expect(resolveBridgeRoute(["--help"], "praxis-telegram")).toEqual({ kind: "telegram", args: ["--help"] });
    expect(resolveBridgeRoute(["--version"], "praxis-feishu")).toEqual({ kind: "feishu", args: ["--version"] });
    expect(resolveBridgeRoute([], "praxis-bridge")).toEqual({ kind: "help" });
    expect(resolveBridgeRoute(["--version"], "praxis-bridge")).toEqual({ kind: "version" });
    expect(resolveBridgeRoute(["slack"], "praxis-bridge")).toEqual({ kind: "unknown", subcommand: "slack" });
  });
});
