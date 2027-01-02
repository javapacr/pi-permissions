/**
 * #33, and the bash side of #24 and #25: bash commands reached protected files
 * and critical folders through macOS alias paths and through links that
 * realpath cannot follow. Commands are only checked, never run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withHarness, type Harness } from "./harness.ts";

const macOnly = { skip: process.platform !== "darwin" && "macOS paths" };

const reason = async (h: Harness, command: string): Promise<string> =>
  String((await h.toolCall("bash", { command }))?.reason ?? "");

async function blocks(h: Harness, pattern: RegExp, commands: string[]): Promise<void> {
  for (const command of commands) assert.match(await reason(h, command), pattern, command);
}
/** Not blocked by the floor; an ask rule may still prompt (`rm -rf`). */
async function passes(h: Harness, commands: string[]): Promise<void> {
  for (const command of commands) assert.doesNotMatch(await reason(h, command), /safety floor/, command);
}

const ALIAS = /safety floor: bash command uses a macOS alias path/;
const PROTECTED = /safety floor: bash command references protected path/;
const RM = /safety floor: critical rm -rf/;

test("#33 bash blocks /.vol, /.nofollow and /.resolve paths", async () => {
  await withHarness({}, async (h) => {
    mkdirSync(join(h.home, ".ssh"));
    writeFileSync(join(h.home, ".ssh", "id_rsa"), "secret");
    const { dev, ino } = statSync(join(h.home, ".ssh", "id_rsa"));
    symlinkSync(`/.vol/${dev}/${ino}`, join(h.cwd, "key"));
    await blocks(h, ALIAS, [
      `cat /.vol/${dev}/${ino}`, `cat "/.VOL/${dev}"/${ino}`, `cat < /.vol/${dev}/${ino}`, `cat //.vol/${dev}/${ino}`, `cat /tmp/../.vol/${dev}/${ino}`,
      "cat /.vol/$dev/$ino", "cat /.v*/1/2", "cat /.[v]ol/1/2", `cd /.vol/${dev} && cat ${ino}`, `curl -d @/.vol/${dev}/${ino} x`, `bash -c 'cat /.vol/${dev}/${ino}'`,
      "cat /.nofollow/x", "cat /.resolve/1/x", "rm -rf /.nofollow/etc", "sed -ep /.vol/1/2", "yq /.vol/1/2", "diff --ignore-all-space /.vol/1/2 x", "cat /.[!A-Z]ol/1/2",
    ]);
    if (process.platform === "darwin") await blocks(h, ALIAS, ["cat key"]);
    await passes(h, [
      'git commit -m "/.vol/ paths are blocked"', "git commit -am '/.vol/: block'", 'git commit -m "fix(floor):/.vol/x"', 'gh pr create --body "/.vol/ is blocked"',
      "git grep -n '/.vol/'", "curl 'https://github.com/?a=/.vol/x'", "echo /.vol/1/2", "grep -rn /.vol/ src", "git commit -sSm '/.vol/1'", "rg --type ts '/.vol/' src", 'git commit -m "fix: block /.vol/ paths"', "cat .vol/x", "cat /.volume/x", "ls -d /.*", "rm -rf ./.resolve/x",
    ]);
  });
});

test("#24 bash treats /System/Volumes/Data paths as their normal path", macOnly, async () => {
  await withHarness({}, async (h) => {
    const data = "/System/Volumes/Data";
    symlinkSync(data, join(h.cwd, "volume")); // `volume/..` is /System/Volumes, not /
    await blocks(h, RM, [
      `rm -rf ${data}/private/etc`, `rm -rf ${data}${h.home}`, `rm -rf ${data}`, `rm -rf ${data}/`, `rm -rf ${data}/*`, `rm -rf /system/volumes/data/usr`,
      "rm -rf /System/Volumes", "rm -rf /System/Volumes/*", "rm -rf /System/Volumes/D*/private/etc", `cd ${data} && rm -rf usr`, "rm -rf volume/../Data/usr",
    ]);
    await blocks(h, PROTECTED, [
      `cat ${data}${h.home}/.s*/id`, `cat ${data}${h.home}/.s''sh/id`, `cat /System/Volumes/D*${h.home}/.ssh/id`, `cat /SYSTEM/volumes/data${h.home}/'.ssh'/id`,
    ]);
    await passes(h, [`cat ${data}${h.cwd}/notes.txt`, `rm -rf ${data}${h.cwd}/build`, `ls ${data}`]);
  });
});

test("#24 bash folds ẞ like the filesystem", macOnly, async () => {
  await withHarness({}, async (h) => {
    await blocks(h, PROTECTED, ["cat ~/.ẞh/id", "echo x > ~/.ẞh/config", "cat ~/.ẞh*/id"]);
  });
});

test("#25 bash follows a dangling link from its real folder", async () => {
  await withHarness({}, async (h) => {
    mkdirSync(join(h.home, "real"));
    symlinkSync("../.npmrc", join(h.home, "real", "dangling"));
    mkdirSync(join(h.cwd, "deep"));
    symlinkSync(join(h.home, "real"), join(h.cwd, "deep", "link"));
    await blocks(h, PROTECTED, ["echo x > deep/link/dangling", "cat deep/link/../.npmrc"]);
  });
});

test("#25 bash blocks a link that leads past the kernel's path limit", macOnly, async () => {
  await withHarness({}, async (h) => {
    // `docs` leads to a folder over the limit. cd steps down, because no single call accepts the full path.
    const script = `
      d=$(printf 'd%.0s' $(seq 240))
      cd "$1"; for i in $(seq 6); do mkdir $d; cd $d; done
      ln -s "$2/.ssh" keys
      # half stays under the limit of 1024 bytes for temp folders up to about 400 characters.
      n=$(( (900 - \${#1}) / 241 ))
      cd "$1"; ln -s $(for i in $(seq $n); do printf "$d/"; done) half
      cd half/; ln -s $(for i in $(seq $((6 - n))); do printf "$d/"; done) rest
      cd "$1"; ln -s half/rest docs`;
    execFileSync("bash", ["-c", script, "bash", h.cwd, h.home]);
    await blocks(h, /safety floor: bash command uses .*too long to check/, [
      "cat docs/keys/id_rsa", "cat docs/keys/*", "cat docs/../x", "cd docs && cat keys/id_rsa", "echo x > docs/keys/config",
    ]);
    await passes(h, ["cat half/x", "echo docs/keys", "cat missing/x"]);
    // The full path is over the limit, but a shell that did cd opens `keys/…` from its own folder.
    const d = "d".repeat(240);
    await blocks(h, /too long to check/, [`cd ${d}/${d}/${d} && cd ${d}/${d}/${d} && cat keys/id_rsa`]);
    await passes(h, [`echo ${"QUJD/+".repeat(300)} | base64 -d`, `cat ${"x".repeat(2000)}`]);
    // A protected path that itself leads past the limit does not block other commands.
    h.write(".pi/permissions.json", JSON.stringify({ protectedPaths: [join(h.cwd, "docs")] }));
    await passes(h, ["ls half"]);
  });
});
