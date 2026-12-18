import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const projectDir = path.resolve(import.meta.dirname, "../../../..");

export function spawnTestServer(env: NodeJS.ProcessEnv) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "shogihome-test-server-"));
  const child = spawn(process.execPath, ["--import", "tsx", path.join(projectDir, "server.ts")], {
    cwd: projectDir,
    env: {
      ...process.env,
      ...env,
      SHOGIHOME_BASE_PATH: directory,
      KIFU_DIR: "",
    },
    stdio: "pipe",
  });
  const closed = new Promise<void>((resolve) => child.once("close", resolve));

  return {
    child,
    directory,
    async stop() {
      child.kill("SIGKILL");
      await closed;
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}
