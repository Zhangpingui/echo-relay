#!/usr/bin/env node
import { launch } from "./launch.mjs";

launch(false).catch((error) => {
  console.error("[EchoRelay]", error.message);
  process.exitCode = 1;
});
