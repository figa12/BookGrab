import { spawn, type ChildProcess } from "child_process";
import { fileURLToPath } from "url";

/**
 * Start tests/mock/mock-backend.mjs on its own port for a unit test file, so
 * client code runs against the same fake Deluge/Transmission as the e2e suite.
 */
export async function startMockBackend(port: number, env: Record<string, string> = {}) {
  const script = fileURLToPath(new URL("../mock/mock-backend.mjs", import.meta.url));
  const child: ChildProcess = spawn(process.execPath, [script], {
    env: { ...process.env, ...env, MOCK_PORT: String(port) },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const origin = `http://127.0.0.1:${port}`;
  // Ready when the server logs that it is listening: no polling, no sleeps.
  await new Promise<void>((resolve, reject) => {
    child.once("exit", (code) => reject(new Error(`mock backend exited with ${code}`)));
    child.stdout!.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("listening")) resolve();
    });
  });
  const post = async (path: string, body?: unknown) =>
    (await fetch(`${origin}${path}`, { method: "POST", body: body ? JSON.stringify(body) : undefined })).json();
  return {
    origin,
    post,
    state: async () => (await fetch(`${origin}/__mock/state`)).json(),
    stop: () =>
      new Promise<void>((resolve) => {
        child.removeAllListeners("exit");
        child.once("exit", () => resolve());
        child.kill("SIGTERM");
      }),
  };
}
