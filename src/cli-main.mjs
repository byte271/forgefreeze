import { once } from "node:events";

import {
  inspectArchive,
  restoreArchive,
  saveArchive,
  verifyArchive
} from "./archive.mjs";
import { startViewer } from "./viewer.mjs";
import { errorMessage, parseNonNegativeInteger } from "./util.mjs";

const VERSION = "0.2.0";

export async function runCli(
  argv,
  {
    stdout = process.stdout,
    stderr = process.stderr
  } = {}
) {
  const [command, ...args] = argv;

  if (!command || command === "help" || command === "--help" || command === "-h") {
    stdout.write(`${HELP}\n`);
    return 0;
  }
  if (command === "--version" || command === "-V" || command === "version") {
    stdout.write(`forgefreeze ${VERSION}\n`);
    return 0;
  }

  try {
    switch (command) {
      case "save":
        return await saveCommand(args, stdout);
      case "inspect":
        return inspectCommand(args, stdout);
      case "verify":
        return verifyCommand(args, stdout, stderr);
      case "open":
        return await openCommand(args, stdout);
      case "restore":
        return restoreCommand(args, stdout);
      default:
        throw usageError(`Unknown command: ${command}`);
    }
  } catch (error) {
    stderr.write(`forgefreeze: ${errorMessage(error)}\n`);
    return error?.usage ? 2 : 1;
  }
}

async function saveCommand(args, stdout) {
  let source;
  let outputPath;
  let collectMetadata = true;
  let downloadAssets = true;
  let force = false;

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--no-metadata") {
      collectMetadata = false;
    } else if (argument === "--no-assets") {
      downloadAssets = false;
    } else if (argument === "--force") {
      force = true;
    } else if (argument === "--output" || argument === "-o") {
      outputPath = requireValue(args, ++index, argument);
    } else if (argument.startsWith("-")) {
      throw usageError(`Unknown save option: ${argument}`);
    } else if (!source) {
      source = argument;
    } else {
      throw usageError(`Unexpected save argument: ${argument}`);
    }
  }
  if (!source) {
    throw usageError("save requires <path|owner/repo|github-url>");
  }

  stdout.write(`Freezing ${source}…\n`);
  const summary = await saveArchive({
    source,
    outputPath,
    collectMetadata,
    downloadAssets,
    force
  });
  stdout.write(`Created ${summary.archivePath}\n`);
  stdout.write(
    `${formatNumber(summary.counts.entries)} files · ` +
      `${formatNumber(summary.counts.records)} metadata records · ` +
      `${formatNumber(summary.counts.objects - 1)} release assets · ` +
      `${summary.manifest.commit_count} commits\n`
  );
  for (const note of collectionNotes(summary.collection)) {
    stdout.write(`Scope note: ${note}\n`);
  }
  return 0;
}

function inspectCommand(args, stdout) {
  const { positional, json } = parseJsonCommand(args, "inspect");
  if (positional.length !== 1) {
    throw usageError("inspect requires <archive>");
  }
  const summary = inspectArchive(positional[0]);
  if (json) {
    stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    stdout.write(formatSummary(summary));
  }
  return 0;
}

function verifyCommand(args, stdout, stderr) {
  const { positional, json } = parseJsonCommand(args, "verify");
  if (positional.length !== 1) {
    throw usageError("verify requires <archive>");
  }
  const result = verifyArchive(positional[0]);
  if (json) {
    stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.valid) {
    stdout.write(
      `Verified ${result.archivePath}\n` +
        `${formatNumber(result.checked.objects)} objects · ` +
        `${formatNumber(result.checked.entries)} files · ` +
        `${formatNumber(result.checked.records)} records\n`
    );
  } else {
    stderr.write(`Verification failed for ${result.archivePath}\n`);
    for (const error of result.errors) {
      stderr.write(`- ${error}\n`);
    }
  }
  return result.valid ? 0 : 1;
}

async function openCommand(args, stdout) {
  let archive;
  let host;
  let port;
  let openBrowser = true;

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--no-browser") {
      openBrowser = false;
    } else if (argument === "--host") {
      host = requireValue(args, ++index, argument);
    } else if (argument === "--port") {
      port = parseNonNegativeInteger(requireValue(args, ++index, argument), "port");
      if (port > 65_535) {
        throw usageError("port must be at most 65535");
      }
    } else if (argument.startsWith("-")) {
      throw usageError(`Unknown open option: ${argument}`);
    } else if (!archive) {
      archive = argument;
    } else {
      throw usageError(`Unexpected open argument: ${argument}`);
    }
  }
  if (!archive) {
    throw usageError("open requires <archive>");
  }

  const viewer = await startViewer(archive, {
    ...(host === undefined ? {} : { host }),
    ...(port === undefined ? {} : { port }),
    openBrowser
  });
  stdout.write(`ForgeFreeze viewer: ${viewer.url}\n`);

  let closing = false;
  const close = () => {
    if (!closing) {
      closing = true;
      viewer.server.close();
    }
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  await once(viewer.server, "close");
  process.removeListener("SIGINT", close);
  process.removeListener("SIGTERM", close);
  return 0;
}

function restoreCommand(args, stdout) {
  const positional = args.filter((argument) => {
    if (argument.startsWith("-")) {
      throw usageError(`Unknown restore option: ${argument}`);
    }
    return true;
  });
  if (positional.length !== 2) {
    throw usageError("restore requires <archive> <directory>");
  }
  const destination = restoreArchive(positional[0], positional[1]);
  stdout.write(`Restored Git repository to ${destination}\n`);
  return 0;
}

function parseJsonCommand(args, command) {
  const positional = [];
  let json = false;
  for (const argument of args) {
    if (argument === "--json") {
      json = true;
    } else if (argument.startsWith("-")) {
      throw usageError(`Unknown ${command} option: ${argument}`);
    } else {
      positional.push(argument);
    }
  }
  return { positional, json };
}

function requireValue(args, index, option) {
  const value = args[index];
  if (value === undefined || value.startsWith("-")) {
    throw usageError(`${option} requires a value`);
  }
  return value;
}

function usageError(message) {
  const error = new Error(message);
  error.usage = true;
  return error;
}

function formatSummary(summary) {
  const { manifest, counts, namespaces } = summary;
  const lines = [
    summary.archivePath,
    `  Source:   ${manifest.source_locator}`,
    `  HEAD:     ${manifest.head_ref} (${manifest.head_oid.slice(0, 12)})`,
    `  Created:  ${manifest.created_at}`,
    `  Commits:  ${manifest.commit_count}`,
    `  Refs:     ${manifest.ref_count}`,
    `  Files:    ${formatNumber(counts.entries)}`,
    `  Objects:  ${formatNumber(counts.objects)}`,
    `  Records:  ${formatNumber(counts.records)}`
  ];
  for (const item of namespaces) {
    lines.push(`    ${item.namespace}: ${formatNumber(item.count)}`);
  }
  for (const note of collectionNotes(summary.collection)) {
    lines.push(`  Scope:    ${note}`);
  }
  return `${lines.join("\n")}\n`;
}

function collectionNotes(collection) {
  if (!collection?.completeness) {
    return [];
  }
  return Object.entries(collection.completeness)
    .filter(([, value]) => value.status !== "complete")
    .map(
      ([name, value]) =>
        `${name} is ${value.status}${value.reason ? ` — ${value.reason}` : ""}`
    );
}

function formatNumber(value) {
  return new Intl.NumberFormat("en-US").format(value);
}

const HELP = `ForgeFreeze ${VERSION}
Archive a complete software project into one verifiable, offline file.

Usage:
  forgefreeze save <path|owner/repo|github-url> [options]
  forgefreeze inspect <archive> [--json]
  forgefreeze verify <archive> [--json]
  forgefreeze open <archive> [options]
  forgefreeze restore <archive> <directory>

Save options:
  -o, --output <file>  Output .forge path
      --no-metadata    Store Git data only
      --no-assets      Store release-asset metadata without asset bytes
      --force          Replace an existing output

Open options:
      --host <host>    Bind address (default: 127.0.0.1)
      --port <port>    TCP port; 0 chooses a free port (default: 0)
      --no-browser     Do not launch a browser

Environment:
  GITHUB_TOKEN         Token for private repositories or higher API limits`;
