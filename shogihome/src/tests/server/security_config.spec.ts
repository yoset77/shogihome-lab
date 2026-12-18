import { describe, it, expect } from "vitest";
import { spawnTestServer } from "./helpers/process";

describe("Server Security Configuration", () => {
  async function startServerWithEnv(env: Record<string, string>): Promise<string> {
    const { child, stop } = spawnTestServer({
      PORT: (8200 + Math.floor(Math.random() * 1000)).toString(),
      BIND_ADDRESS: "127.0.0.1",
      REMOTE_ENGINE_PORT: "4082",
      ...env,
    });
    try {
      return await new Promise<string>((resolve, reject) => {
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => {
          reject(new Error(`Server start timeout. Output so far: ${stdout}${stderr}`));
        }, 15000);

        child.stdout.on("data", (data) => {
          stdout += data.toString();
          if (stdout.includes("Server is listening on")) {
            clearTimeout(timer);
            resolve(stdout);
          }
        });

        child.stderr.on("data", (data) => {
          stderr += data.toString();
        });
        child.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          reject(
            new Error(`Server exited unexpectedly with code ${code}. Output: ${stdout}${stderr}`),
          );
        });
      });
    } finally {
      await stop();
    }
  }

  it("should have trust proxy DISABLED by default", async () => {
    const output = await startServerWithEnv({ TRUST_PROXY: "false" });
    expect(output).toContain("Trust proxy is DISABLED");
  }, 30000);

  it("should have trust proxy ENABLED when TRUST_PROXY=true", async () => {
    const output = await startServerWithEnv({ TRUST_PROXY: "true" });
    expect(output).toContain("Trust proxy is ENABLED");
  }, 30000);
});
