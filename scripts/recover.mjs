#!/usr/bin/env bun
// Full local recovery for the Free OC gateway:
//   1. runs offline self-tests (unless --no-selftest)
//   2. with --reset-usage: stops the gateway, archives usage.json, then
//      restarts fresh so in-memory counters cannot rewrite the old history
//   3. runs doctor --fix --restart (repairs local service/config/state)
//   4. runs the live end-to-end verification unless --no-verify
// This resets local process state only; upstream server-side quota/cooldown
// cannot be reset from this machine.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const HOME = process.env.HOME || os.homedir();
const args = new Set(process.argv.slice(2));
const resetUsage = args.has("--reset-usage");
const skipVerify = args.has("--no-verify");
const skipSelftest = args.has("--no-selftest");
const stateRoot = process.env.XDG_STATE_HOME || path.join(HOME, ".local", "state");
const stateDir = process.env.FREE_OC_USAGE_STATE_DIR || path.join(stateRoot, "free-oc");
const pidFile = path.join(stateRoot, "free-oc", "gateway.pid");
const serviceName = "free-oc-gateway";

function runStep(label, script, scriptArgs = []) {
  console.log(`\n== ${label} ==`);
  const file = path.join(SCRIPT_DIR, script);
  if (!fs.existsSync(file)) {
    console.error(`Missing script: ${file}`);
    return 1;
  }
  const proc = spawnSync(process.execPath, [file, ...scriptArgs], {
    stdio: "inherit",
    env: process.env,
  });
  return typeof proc.status === "number" ? proc.status : 1;
}

function stopGatewayForUsageArchive() {
  const unitExists = spawnSync("systemctl", ["--user", "cat", `${serviceName}.service`], { stdio: "ignore" }).status === 0;
  if (unitExists) {
    const stopped = spawnSync("systemctl", ["--user", "stop", serviceName], { stdio: "inherit" });
    if (stopped.status === 0) {
      console.log("Stopped free-oc-gateway service before archiving usage history.");
      return;
    }
  }
  let pid = 0;
  try {
    pid = Number(fs.readFileSync(pidFile, "utf8").trim());
  } catch {}
  if (pid > 0) {
    try {
      process.kill(pid, "SIGTERM");
      console.log(`Stopped fallback gateway process ${pid} before archiving usage history.`);
      spawnSync("sleep", ["0.5"]);
    } catch {}
  }
}

async function archiveUsageIfRequested() {
  if (!resetUsage) return;
  const usageFile = path.join(stateDir, "usage.json");
  if (!fs.existsSync(usageFile)) {
    console.log("Usage reset requested; no usage file exists yet.");
    return;
  }
  stopGatewayForUsageArchive();
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(".", "");
  const archived = path.join(stateDir, `usage.${stamp}.bak`);
  fs.renameSync(usageFile, archived);
  console.log(`Archived usage history to ${archived}`);
}

console.log("== Free OC recovery ==");

if (!skipSelftest) {
  const code = runStep("Offline self-test", "selftest.mjs");
  if (code !== 0) {
    console.error("\nOffline self-test failed; aborting recovery.");
    process.exit(1);
  }
}

await archiveUsageIfRequested();

const doctorCode = runStep("Doctor + repair + gateway restart", "doctor.mjs", ["--fix", "--restart"]);
if (doctorCode !== 0) {
  console.error("\nDoctor found unresolved local problems. See FAIL items above.");
  if (process.env.FREE_OC_DEBUG !== "1") {
    console.error("Check logs: journalctl --user -u free-oc-gateway -n 100 --no-pager");
  }
  process.exit(1);
}

if (!skipVerify) {
  const verifyCode = runStep("Live end-to-end verification", "verify.mjs");
  if (verifyCode !== 0) {
    console.error("\nLocal recovery and doctor passed, but live verification failed.");
    console.error("If the failure is 429/403 from upstream, this is server-side quota or IP cooldown:");
    console.error("  - wait a few minutes instead of changing IP first");
    console.error("  - inspect http://127.0.0.1:20129/ and /health (gate.status)");
    console.error("  - for softer pacing set FREE_OC_MIN_INTERVAL_MS=400 and FREE_OC_MAX_CONCURRENCY=1");
    process.exit(1);
  }
}

console.log("\nRECOVERY COMPLETE: local sessions/stats were reset; gateway and config are healthy.");
if (resetUsage) console.log("Token usage history was archived and the restarted gateway starts accounting from zero.");
else console.log("Token usage history was preserved. Use --reset-usage to archive and reset it.");
