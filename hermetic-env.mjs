/**
 * Shared by the test suites: an environment that cannot reach a real node, a
 * real wallet file, or the real audit log.
 *
 *   - HOME is a fresh temp directory (wallet file and audit log live under it)
 *   - every inherited KASPA_* variable is dropped, so nothing from the
 *     developer's shell (a password, a mnemonic, a second endpoint) leaks in
 *   - both endpoint variables point at a port where nothing listens
 *
 * Not a suite itself; run-tests.mjs does not list it.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const DEAD_ENDPOINT = "ws://127.0.0.1:1";

const tempHomes = [];
const servers = new Set();

function cleanUp() {
  for (const child of servers) {
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
  }
  for (const dir of tempHomes) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}
process.on("exit", cleanUp);
// A suite's servers run in their own session (see startServer), so Ctrl-C
// does not reach them. Without this an interrupted run would leave a server
// listening, and the next run would be answered by that old process.
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
  process.on(signal, () => {
    cleanUp();
    process.exit(code);
  });
}

function freshHome() {
  const dir = mkdtempSync(join(tmpdir(), "kaspa-mcp-test-"));
  tempHomes.push(dir);
  return dir;
}

/** Environment for a spawned server. `extra` wins over the defaults. */
export function hermeticEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("KASPA_")) env[k] = v;
  }
  env.HOME = freshHome();
  env.KASPA_ENDPOINT = DEAD_ENDPOINT;
  env.KASPA_BORSH_ENDPOINT = DEAD_ENDPOINT;
  return { ...env, ...extra };
}

/**
 * The same, applied to this process. Call it before importing anything from
 * dist/: those modules read HOME and the KASPA_* variables when they load.
 */
export function applyHermeticEnv(extra = {}) {
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("KASPA_")) delete process.env[k];
  }
  process.env.HOME = freshHome();
  process.env.KASPA_ENDPOINT = DEAD_ENDPOINT;
  process.env.KASPA_BORSH_ENDPOINT = DEAD_ENDPOINT;
  Object.assign(process.env, extra);
  return process.env.HOME;
}

/**
 * Start a server for a suite (`node dist/index.js` unless `args` says
 * otherwise) and return the child process, with one addition:
 *
 *   child.listening   a promise that resolves when THIS child has reported
 *                     that its HTTP listener is bound, and rejects if it
 *                     exits first or takes too long.
 *
 * Wait on that, never on "something answers on the port": a server left over
 * from an earlier run answers too, and the suite would then pass or fail on
 * an old build. The child has no controlling terminal (it cannot stop at a
 * password or approval prompt on the developer's terminal) and is killed
 * when the suite ends for any reason, an interrupt included.
 */
export function startServer(env, args = ["dist/index.js"], timeoutMs = 10_000) {
  const child = spawn("node", args, { env, stdio: ["ignore", "ignore", "pipe"], detached: true });
  servers.add(child);
  let stderr = "";
  let exit = null;
  child.stderr.on("data", (b) => { stderr += b.toString("utf8"); });
  child.on("exit", (code, signal) => {
    exit = { code, signal };
    servers.delete(child);
  });
  child.listening = new Promise((resolve, reject) => {
    const started = Date.now();
    const look = () => {
      if (/HTTP MCP server bound to 127\.0\.0\.1:\d+/.test(stderr)) return resolve();
      const tail = stderr.trim().split("\n").slice(-6).join("\n");
      if (exit) {
        return reject(new Error(`the server exited (code ${exit.code}, signal ${exit.signal}) before it was listening:\n${tail}`));
      }
      if (Date.now() - started > timeoutMs) {
        return reject(new Error(`the server was not listening after ${timeoutMs}ms:\n${tail}`));
      }
      setTimeout(look, 20);
    };
    look();
  });
  child.listening.catch(() => { /* reported to whoever awaits it */ });
  return child;
}
