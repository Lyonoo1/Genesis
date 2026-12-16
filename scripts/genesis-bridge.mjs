#!/usr/bin/env node

import fsSync from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startCli } from "../web/public/bridge.mjs";

export * from "../web/public/bridge.mjs";

function isMainEntry() {
  if (!process.argv[1]) return false;
  try {
    return fsSync.realpathSync(process.argv[1]) === fsSync.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isMainEntry()) {
  startCli();
}
