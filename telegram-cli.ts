#!/usr/bin/env node
import { runTelegramCli } from "./telegram.server";

runTelegramCli().then((code) => {
  process.exitCode = code;
});
