import { describe, expect, test } from "vitest";
import { openPraxisLink } from "../server/herdr.js";

describe("praxis link", () => {
  test("refuses to open without a socket or a remote host", async () => {
    await expect(openPraxisLink({})).rejects.toThrow(/missing daemon socket/);
  });
});
