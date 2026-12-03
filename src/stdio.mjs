// stdio transport: one JSON-RPC message per line on stdin, one per line on
// stdout. stdout belongs to the protocol, so every diagnostic goes to stderr.
//
// This server is local by design. It has no HTTP listener and no
// authentication layer, and the API key sits in its environment; do not put it
// behind a network proxy to make it "remote".

import { createInterface } from "node:readline";

import { loadConfig } from "./config.mjs";
import { SERVER_INFO, handlePayload, parseErrorResponse } from "./protocol.mjs";

/**
 * Start serving on the given streams and return a promise that resolves once
 * the input has ended AND every in-flight request has been answered.
 *
 * Streams and env are parameters so the loop can be tested in-process.
 */
export function runStdioServer({
  input = process.stdin,
  output = process.stdout,
  errorOutput = process.stderr,
  env = process.env,
  deps = {},
} = {}) {
  const log = (text) => errorOutput.write(`[${SERVER_INFO.name}] ${text}\n`);
  const config = loadConfig(env);
  const context = { config, deps, log };

  log(`v${SERVER_INFO.version} started (stdio)`);
  for (const problem of config.problems) log(`configuration problem: ${problem}`);
  // Echo the parsed home point: "longitude,latitude" typed in the wrong order
  // is still a valid coordinate, and seeing it here is the only hint.
  if (config.home) log(`home point: latitude ${config.home.lat}, longitude ${config.home.lon}`);

  // The client closing its end of the pipe is the normal way to stop us; an
  // EPIPE on write then is expected and must not crash with a stack trace.
  output.on?.("error", (error) => {
    if (error?.code !== "EPIPE") log(`output error: ${error?.message ?? error}`);
  });

  const send = (response) => {
    if (response !== null) output.write(`${JSON.stringify(response)}\n`);
  };

  // Requests are handled concurrently (a slow geocode must not block a
  // `tools/list`), so track them to be able to drain before exiting.
  const inFlight = new Set();

  // `crlfDelay: Infinity` treats \r\n as one line break, which matters on Windows.
  const lines = createInterface({ input, crlfDelay: Infinity });
  lines.on("line", (line) => {
    if (line.trim() === "") return;

    let payload;
    try {
      payload = JSON.parse(line);
    } catch {
      send(parseErrorResponse());
      return;
    }

    const task = handlePayload(payload, context)
      .then(send)
      .catch((error) => log(`unhandled error: ${error?.stack ?? error}`))
      .finally(() => inFlight.delete(task));
    inFlight.add(task);
  });

  return new Promise((resolve) => {
    lines.on("close", async () => {
      await Promise.allSettled([...inFlight]);
      resolve();
    });
    // A broken input pipe (the client died) must end the server quietly, not
    // crash it with an uncaught exception. readline does not close itself on
    // an input error, so do it here; "close" above then drains and resolves.
    // Newer Node versions re-emit the stream's error on the readline
    // interface, older ones do not, so listen on both and report it once.
    let inputFailed = false;
    const onInputError = (error) => {
      if (inputFailed) return;
      inputFailed = true;
      log(`input error: ${error?.message ?? error}`);
      lines.close();
    };
    input.on?.("error", onInputError);
    lines.on("error", onInputError);
  });
}
