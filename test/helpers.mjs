import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  writeFileSync
} from "node:fs";
import { join } from "node:path";

export function createFixtureRepository() {
  const root = mkdtempSync(join(process.cwd(), ".forgefreeze-test-"));
  const repository = join(root, "repository");
  mkdirSync(repository);
  git(repository, ["init", "-b", "main", "--quiet"]);
  git(repository, ["config", "user.name", "ForgeFreeze Test"]);
  git(repository, ["config", "user.email", "test@forgefreeze.invalid"]);

  mkdirSync(join(repository, "src"));
  writeFileSync(
    join(repository, "README.md"),
    "# Fixture\n\nA repository preserved by ForgeFreeze.\n"
  );
  writeFileSync(join(repository, "src", "index.js"), "export const answer = 42;\n");
  writeFileSync(join(repository, "danger.html"), "<script>alert('never execute me')</script>\n");
  writeFileSync(join(repository, "binary.dat"), Buffer.from([0, 1, 2, 3, 255]));
  git(repository, ["add", "."]);
  git(repository, ["commit", "--quiet", "-m", "Initial fixture"]);
  git(repository, ["tag", "v0.1.0"]);

  writeFileSync(join(repository, "src", "index.js"), "export const answer = 43;\n");
  git(repository, ["add", "src/index.js"]);
  git(repository, ["commit", "--quiet", "-m", "Update answer"]);

  return {
    root,
    repository,
    archive: join(root, "fixture.forge"),
    restored: join(root, "restored")
  };
}

export function git(repository, args, options = {}) {
  return execFileSync("git", ["-C", repository, ...args], {
    encoding: options.encoding ?? "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  });
}
