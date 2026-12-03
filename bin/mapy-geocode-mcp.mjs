#!/usr/bin/env node
// Entry point for `npx mapy-geocode-mcp` / the `bin` shim. All logic lives in
// src/ so tests can import it without starting a process.
import { runStdioServer } from "../src/stdio.mjs";

runStdioServer();
