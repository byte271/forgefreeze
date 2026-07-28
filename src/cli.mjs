#!/usr/bin/env node

const originalEmitWarning = process.emitWarning.bind(process);
process.emitWarning = (warning, ...arguments_) => {
  const message = warning instanceof Error ? warning.message : String(warning);
  const type =
    typeof arguments_[0] === "string"
      ? arguments_[0]
      : arguments_[0]?.type;
  if (type === "ExperimentalWarning" && message.includes("SQLite")) {
    return;
  }
  return originalEmitWarning(warning, ...arguments_);
};

export async function runCli(...arguments_) {
  const cli = await import("./cli-main.mjs");
  return cli.runCli(...arguments_);
}

if (process.argv[1]) {
  const { realpathSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  if (realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
    process.exitCode = await runCli(process.argv.slice(2));
  }
}
