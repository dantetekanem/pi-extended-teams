// Runs one headless external harness CLI inside this detached process group.
// Pi holds the other end of this process's IPC channel. When Pi goes away for
// any reason, including a signal or crash that skips its exit hook, the
// channel closes and the whole group ends with it.
import { spawn } from "node:child_process";

const [command, ...args] = process.argv.slice(2);

function endGroup() {
  try {
    process.kill(-process.pid, "SIGKILL");
  } catch {
    process.exit(1);
  }
}

function release(exitCode) {
  process.off("disconnect", endGroup);
  process.exitCode = exitCode;
  if (process.connected) process.disconnect();
}

process.once("disconnect", endGroup);
if (!process.connected) endGroup();

// The CLI shares this process's stdio; fd 3 is replaced so it never holds Pi's channel.
const cli = spawn(command, args, { stdio: ["inherit", "inherit", "inherit", "ignore"] });
cli.once("error", error => {
  process.stderr.write(`External harness command failed to start: ${error.code ?? "unknown"}\n`);
  release(127);
});
cli.once("exit", code => release(code ?? 1));
