// Keep development media servers behind the same readiness gate as production.
import fs from "node:fs";
import net from "node:net";
import { readAppConfig } from "../src/utils/appConfig.ts";

const port = readAppConfig().port;
if (process.argv[2] === "check") {
  for (const binary of ["objs/srs", "objs/goryu"]) {
    try {
      fs.accessSync(binary, fs.constants.X_OK);
    } catch {
      console.error(
        `[dev] ${binary} is missing or not executable; run npm run dev-install.`,
      );
      process.exit(1);
    }
  }
  const server = net.createServer();
  server.on("error", (err) => {
    console.error(
      `[dev] Cannot start the control plane on port ${port}: ${err.message}`,
    );
    process.exitCode = 1;
  });
  server.listen(port, "0.0.0.0", () => server.close());
} else {
  const deadline = Date.now() + 60_000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/ready`, {
        signal: AbortSignal.timeout(1000),
      });
      if (response.ok) {
        ready = true;
        break;
      }
    } catch {
      // The control plane has not started listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (!ready) {
    console.error(
      `[dev] Control plane was not ready on port ${port} after 60 seconds.`,
    );
    process.exitCode = 1;
  }
}
