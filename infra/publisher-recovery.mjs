import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const frontend = fileURLToPath(new URL("../frontend", import.meta.url));
const compose = ["compose", "-f", "compose.yaml", "-f", "compose.kafka.yaml"];
function publisher(action) {
  execFileSync("docker", [...compose, action, "publisher"], { cwd: root, stdio: "inherit" });
}

publisher("stop");
let restarted = false;
try {
  const fixture = spawn("docker", [
    "run", "--rm", "--network", "pinglet-local_default",
    "-v", frontend + ":/tests:ro", "-w", "/tests", "-e", "TEST_PUBLISHER_RECOVERY=1",
    "node:22-alpine", "node", "cluster-test.mjs"
  ], { stdio: ["ignore", "pipe", "inherit"] });
  const finished = once(fixture, "close");
  for await (const line of createInterface({ input: fixture.stdout })) {
    console.log(line);
    if (line === "MESSAGE_COMMITTED_WITH_PUBLISHER_STOPPED") {
      publisher("start");
      restarted = true;
    }
  }
  const [code] = await finished;
  if (code !== 0 || !restarted) throw new Error("Publisher recovery test failed.");
} finally {
  if (!restarted) publisher("start");
}
