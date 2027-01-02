/**
 * W2 (#39): read-only commands run without a prompt. Commands that write or
 * delete are only ever passed to the checker as text. The marker programs git
 * really runs here create one file and do nothing else.
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs, {
  appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { canonicalize } from "../canonicalize.ts";
import { isSelfContained } from "../readonly-gitdir.ts";
import { checkConfig, inspectRepository } from "../readonly-git.ts";
import { parseReadOnly, runsReadOnly } from "../readonly.ts";
import { withHarness, type Harness, type HarnessOptions, type SiblingCall } from "./harness.ts";

for (const name of Object.keys(process.env)) {
  if (/^(GIT_|BASH_FUNC_)/.test(name)) delete process.env[name];
}
delete process.env.XDG_CONFIG_HOME;
delete process.env.GREP_OPTIONS;
delete process.env.BASH_ENV;
// A system-wide filter or trace setting would make git prompt.
process.env.GIT_CONFIG_NOSYSTEM = "1";

const FOUND_GIT = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
// Apple's /usr/bin/git only starts another git, so it never runs free.
const GIT = process.platform === "darwin" && FOUND_GIT === "/usr/bin/git"
  ? execFileSync("/usr/bin/xcrun", ["--find", "git"], { encoding: "utf8" }).trim()
  : FOUND_GIT;
process.env.PATH = [dirname(GIT), "/usr/bin", "/bin"].join(delimiter);

const DEFAULT = { flags: { "permission-mode": "default" } } as const;
const STAMP = Symbol.for("pi-claude-sandbox.original-command");
const darwinOnly = { skip: process.platform !== "darwin" };

type Outcome = "free" | "prompt" | "blocked";

/** What happens to one bash call; a prompt is answered with a refusal. */
async function outcome(h: Harness, input: Record<string, unknown>, siblings: SiblingCall[] = [], tool = "bash"): Promise<Outcome> {
  const shown = h.dialogs.length;
  const verdict = await h.toolCall(tool, input, true, siblings);
  if (h.dialogs.length > shown) return "prompt";
  return verdict === undefined ? "free" : "blocked";
}

async function expectAll(h: Harness, expected: Outcome, commands: string[]) {
  const actual: Record<string, Outcome> = {};
  for (const command of commands) actual[command] = await outcome(h, { command });
  assert.deepEqual(actual, Object.fromEntries(commands.map((command) => [command, expected])));
}

async function session(opts: HarnessOptions, fn: (h: Harness) => Promise<void>) {
  await withHarness(opts, async (h) => {
    await h.sessionStart();
    await fn(h);
  });
}

async function withEnv(vars: Record<string, string>, fn: () => Promise<void> | void) {
  const saved = Object.keys(vars).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, vars);
  try {
    await fn();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

async function withFolder(fn: (folder: string) => Promise<void>) {
  const folder = mkdtempSync(join(tmpdir(), "piperm-x-"));
  try {
    await fn(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync(GIT, args, { cwd, encoding: "utf8", timeout: 10_000, stdio: ["pipe", "pipe", "pipe"] });

function put(path: string, content = "") {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function program(path: string, body = "") {
  put(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

/** A program the user's account cannot write to. */
function lockedProgram(path: string) {
  program(path);
  chmodSync(path, 0o555);
}

function makeRepo(folder: string) {
  git(folder, "init", "-q", "-b", "main");
  put(join(folder, "a.txt"), "one\n");
  git(folder, "add", "a.txt");
  git(folder, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "first");
}

async function repoSession(opts: HarnessOptions, fn: (h: Harness) => Promise<void>) {
  await session(opts, async (h) => {
    makeRepo(h.cwd);
    await fn(h);
  });
}

// ---------------------------------------------------------------- W2-101

const FREE_COMMANDS = [
  "ls", "ls -la", "ls -1 -R --color=never src", "cat a.txt", "head -n 5 a.txt", "head -5 a.txt", "tail -f a.txt",
  "wc -lw a.txt", "grep -rn TODO .", "grep -A3 -m1 x a.txt", "grep -r '--include=*.ts' --exclude-dir=node_modules x .",
  "find . -name '*.ts' -type f -print0", "du -sh .", "du -d1 .", "du -d 1 .", "stat a.txt", "pwd -P", "echo -n hi",
  "which git", "git status", "git status -sb", "git status -uno --porcelain=v2", "git log", "git log --oneline -n5",
  "git log -5 --format=%h '--since=2 weeks ago' --author=t", "git log --stat -w", "git log --name-only HEAD^..HEAD", "git log --graph --all --numstat",
  "git rev-parse --abbrev-ref HEAD",
  "git rev-parse --show-toplevel", "git ls-files -m -o --exclude-standard", "ls -- a.txt",
];

for (const mode of ["default", "acceptEdits"]) {
  test(`W2-101 listed commands run without a prompt in ${mode} mode, with no allow rule`, async () => {
    await repoSession({ flags: { "permission-mode": mode } }, async (h) => {
      await expectAll(h, "free", FREE_COMMANDS);
    });
  });
}

test("W2-101 a command outside the list still prompts", async () => {
  await repoSession(DEFAULT, async (h) => {
    await expectAll(h, "prompt", ["npm test", "sed -n p a.txt", "diff a b", "sort a", "env", "git branch", "git", "rg x"]);
  });
});

// ---------------------------------------------------------------- W2-102

test("W2-101 a listed command behind rtk or mise exec prompts; ask and deny rules still see it", async () => {
  const wrapped = [
    "rtk git status", "rtk ls", "rtk proxy git status", "rtk git log", "ls && rtk git status", "mise exec -- ls", "mise x -- git status",
  ];
  await repoSession(DEFAULT, (h) => expectAll(h, "prompt", wrapped));
  await repoSession({ ...DEFAULT, projectConfig: { permissions: { deny: ["Bash(git status*)"] } } }, async (h) => {
    await expectAll(h, "blocked", ["git status", "ls; git status", "rtk git status", "mise exec -- git status"]);
  });
});

test("W2-102 a chain or pipe of listed commands runs free", async () => {
  await repoSession(DEFAULT, async (h) => {
    await expectAll(h, "free", [
      "ls | wc -l", "git log --oneline | head -3", "cat a.txt && ls || echo no; pwd", "ls|grep a", "ls\t;\tpwd",
    ]);
  });
});

test("W2-102 git runs free in a chain only after echo and pwd, which cannot hold it back", async () => {
  await repoSession(DEFAULT, async (h) => {
    await expectAll(h, "prompt", [
      "tail -f go.txt | head -n 1; git status", "ls; git status", "git log | head -3; git status", "cat a.txt | git log", "git status; ls && git log",
      // A slow pattern, or a .gitignore that is a pipe, lets a git wait as well.
      "git log '--grep=\\([a-mo-z ]*\\)*\\1#'; git status", "git status; git status",
    ]);
    await expectAll(h, "free", ["echo a; pwd && git log | head -3; ls", "git status | cat"]);
  });
});

test("W2-102 one unlisted part makes the whole chain prompt", async () => {
  await session(DEFAULT, async (h) => {
    await expectAll(h, "prompt", ["ls | sh", "ls && npm test", "ls; rm x", "echo a | tee out", "npm test || ls"]);
  });
});

test("W2-102 an empty part or another operator prompts", async () => {
  await session(DEFAULT, async (h) => {
    await expectAll(h, "prompt", ["ls;", "ls ; ; ls", "; ls", "ls ||", "ls ;; ls", "ls &", "ls & pwd", "ls &&& pwd", "ls |& cat", "ls\nls"]);
  });
});

// ---------------------------------------------------------------- W2-103

test("W2-103 redirects and substitutions prompt", async () => {
  await session(DEFAULT, async (h) => {
    await expectAll(h, "prompt", ["ls > f", "cat a >> f", "ls 2>&1", "cat < a", "ls $(npm -v)", "ls `id`", "echo $HOME", 'ls "$(id)"', "cat <(ls)"]);
  });
});

test("W2-103 write and exec forms of find and git prompt", async () => {
  await repoSession(DEFAULT, async (h) => {
    await expectAll(h, "prompt", [
      "find . -delete", "find . -exec rm x \\;", "find . -fprint out", "find . -ok rm x", "find . '-delete'", 
      "git -c core.pager=x log", "git -C .. status", "git --no-pager log", "git log --output=f", "git log --ext-diff",
      "git log --textconv", "git commit -m x", "git stash",
    ]);
  });
});

test("W2-103 a flag is checked wherever it stands, also after --", async () => {
  await repoSession(DEFAULT, async (h) => {
    await expectAll(h, "prompt", ["find . -name -- -delete", "git log --grep -- --output=f", "du -d -- -L x", "find . -mtime -1"]);
    await expectAll(h, "free", ["find . -name -- -print", "git log -- a.txt"]);
  });
});

test("W2-103 long and find flags match exactly, clusters only where listed", async () => {
  await repoSession(DEFAULT, async (h) => {
    await expectAll(h, "prompt", [
      "git log --outp=f", "git log --no-col", "git log --patc", "ls --col", "ls --sort=size", "ls -L", "ls -lL", "du -L .",
      "du -d1h .", "grep -R x .", "grep -f p a", "grep -3 x a", "grep --include x .", "wc --files0-from=f", "find -L .",
      "git status -v", "git status -uz", "git log -pn", "git log -wp", "git ls-files -mo", "git status --short=1",
      "git rev-parse --parseopt", "find . -nam x",
    ]);
  });
});

/** The documented short letters and other flags of each command with a fixed list. */
const FLAG_LISTS: Array<[string, string, string[]]> = [
  ["wc", "lwcmL", []],
  ["du", "shackmd", []],
  ["grep", "rnilLcvwxEFPohHqsIemABC", ["--include=x", "--exclude=x", "--exclude-dir=x", "--color", "--color=never"]],
  ["find", "oa", "-name -iname -path -ipath -regex -type -maxdepth -mindepth -size -mtime -mmin -newer -empty -prune -print -print0 -not".split(" ")],
  ["git status", "sbu", ["--short", "--branch", "--porcelain", "--untracked-files"]],
  ["git log", "nw", "-5 --stat --numstat --shortstat --name-only --name-status --oneline --graph --all --decorate --abbrev-commit --reverse --follow --first-parent --no-merges --merges --no-color --max-count=1 --since=x --until=x --author=x --grep=x --format=x --pretty=x".split(" ")],
  ["git rev-parse", "", ["--short", "--abbrev-ref", "--show-toplevel", "--git-dir"]],
  ["git ls-files", "mosc", ["--modified", "--others", "--cached", "--stage", "--exclude-standard"]],
];

const REJECTED_FLAGS: Array<[string, string]> = [
  ...["--show-signature", "--submodule", "--remerge-diff", "--no-index", "-O", "-G", "-m", "--output=f", "--ext-diff", "--textconv"]
    .map((flag): [string, string] => ["git log", flag]),
  ...("-p -U0 -U -c -L1,1:a -S -pn -np -wp -n1p -1p --patch --patch=x --patch-with-stat --patch-with-raw --unified --unified=0 --cc --combined-all-paths --dd "
    + "--diff-merges=on --word-diff --word-diff=color --color-words --color-words=. --binary --full-index --function-context --inter-hunk-context=1 "
    + "--raw --check --walk-reflogs --notes --ita-visible-in-index --cached --staged").split(" ").map((flag): [string, string] => ["git log", flag]),
  ["grep", "--file=f"], ["grep", "--exclude-from=f"], ["find", "-follow"], ["find", "-files0-from"], ["du", "--files0-from=f"],
  ["git ls-files", "-X"], ["git ls-files", "--exclude-from=f"], ["git status", "--ignored"], ["git status", "--verbose"],
];

const PRINTS_CONTENT = ["git diff", "git diff --stat", "git show", "git show HEAD:a.txt", "git log -p", "git log --patch", "git log -U0", "git log -n1 -p"];

test("W2-103 git diff, git show and the forms of git log that print file content prompt, with no rule set", async () => {
  await repoSession(DEFAULT, async (h) => {
    await expectAll(h, "prompt", [...PRINTS_CONTENT, "git status && git diff", "git log | head; git show"]);
  });
});

test("W2-103 every documented flag is accepted and every other one rejected", () => {
  const letters = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
  for (const [command, short, others] of FLAG_LISTS) {
    for (const flag of [...[...short].map((letter) => `-${letter}`), ...others]) {
      assert.ok(parseReadOnly(`${command} ${flag}`), `${command} ${flag}`);
    }
    for (const letter of letters) {
      if (!short.includes(letter)) assert.equal(parseReadOnly(`${command} -${letter}`), undefined, `${command} -${letter}`);
    }
  }
  for (const letter of letters) assert.equal(parseReadOnly(`ls -${letter}`) !== undefined, letter !== "L", `ls -${letter}`);
  for (const [command, flag] of REJECTED_FLAGS) assert.equal(parseReadOnly(`${command} ${flag}`), undefined, `${command} ${flag}`);
});

test("W2-103 a %(describe) format, which starts another git, prompts", async () => {
  await repoSession(DEFAULT, async (h) => {
    await expectAll(h, "prompt", ["git log '--format=%(describe)'", "git log '--pretty=%h %(describe:tags)'"]);
  });
});

test("W2-103 a %G format, which runs gpg, prompts", async () => {
  await repoSession(DEFAULT, async (h) => {
    await expectAll(h, "prompt", ["git log --format=%G?", "git log --pretty=%-GS", "git log '--format=% GK'", "git log '--format=%+GG'"]);
    await expectAll(h, "free", ["git log --format=%h%d", "echo %G"]);
  });
});

test("W2-103 the command must be a bare word", async () => {
  await repoSession(DEFAULT, async (h) => {
    await expectAll(h, "prompt", ["/bin/ls", "./ls", "'ls'", '"ls"', "\\ls", "FOO=1 ls", "cd /tmp", "git 'status'", "time ls", "! ls", "sudo ls"]);
  });
});

// ---------------------------------------------------------------- W2-105

test("W2-105 anything bash would expand or the parser cannot read prompts", async () => {
  await session(DEFAULT, async (h) => {
    await expectAll(h, "prompt", [
      "ls $X", "cat a*", "cat ?", "cat [a]", "cat {a,b}", "ls ~user", "ls a~1", 'ls ~"/x"', "ls ~''", "ls x=~/y", "ls # x",
      "echo (x)", "echo (x", "echo x)", "echo {a", "echo a}", "cat [a", "cat a]", 'cat "a$b"', 'cat "a\\b"', 'cat "a`b`"', "cat 'unterminated", "cat a\\ b",
    ]);
  });
});

test("W2-105 a word that mixes plain and quoted text prompts; quoted as a whole it runs free", async () => {
  await repoSession(DEFAULT, async (h) => {
    await expectAll(h, "prompt", [
      "cat 'a'b", "cat a'b'", "cat 'a''b'", "cat 'a'\"b\"", "cat ~/'a b'", "grep -r --include='*.ts' x .", "git log --format='%h %s'",
      'git log --since="2 weeks ago"', "l's'", 'find . -delet"e"',
    ]);
    await expectAll(h, "free", ["cat 'a b'", "grep -r '--include=*.ts' x .", "git log '--format=%h %s'", 'git log "--since=2 weeks ago"', "ls 'a';pwd"]);
  });
});

test("W2-105 control characters and unquoted non-ASCII prompt", async () => {
  await session(DEFAULT, async (h) => {
    await expectAll(h, "prompt", [
      "cat é", "cat a\u00a0", "ls\u00a0", "\u00a0ls", "ls\r", "cat 'a\tb'", "cat a\rb", "cat 'a\nb'", "cat a\u0001", "echo 'a\u007f'",
    ]);
    await expectAll(h, "free", ["cat 'é x'", "cat\ta.txt", "ls\n", "  ls  ", "ls ~", "ls ~/", "echo '$x * ; | > \\'"]);
  });
});

test("W2-105 only a bash call with command and timeout runs free", async () => {
  await session(DEFAULT, async (h) => {
    assert.equal(await outcome(h, { command: "ls", timeout: 5 }), "free");
    assert.equal(await outcome(h, { command: "ls", cwd: "/" }), "prompt");
    assert.equal(await outcome(h, { command: "ls" }, [], "powershell"), "prompt");
  });
});

test("W2-105 the sandbox stamp, when present, is the command judged", async () => {
  await session(DEFAULT, async (h) => {
    const stamped = (original: string, command: string) => Object.defineProperty({ command }, STAMP, { value: original });
    assert.equal(await outcome(h, stamped("ls", "sandbox-exec -p x ls")), "free");
    assert.equal(await outcome(h, stamped("ls\u00a0", "ls")), "prompt");
    assert.equal(await outcome(h, stamped("npm test", "ls")), "prompt");
  });
});

test("W2-105 grep prompts while GREP_OPTIONS is set", async () => {
  await session(DEFAULT, async (h) => {
    await withEnv({ GREP_OPTIONS: "" }, async () => {
      await expectAll(h, "prompt", ["grep x a", "ls | grep x"]);
      await expectAll(h, "free", ["ls"]);
    });
  });
});

for (const name of ["BASH_ENV", "BASH_FUNC_ls%%"]) {
  test(`W2-105 every command prompts while ${name} is set`, async () => {
    await session(DEFAULT, async (h) => {
      await withEnv({ [name]: "x" }, () => expectAll(h, "prompt", ["ls", "echo a"]));
    });
  });
}

test("W2-105 git prompts outside a repository and on a broken config", async () => {
  await session(DEFAULT, async (h) => {
    await expectAll(h, "prompt", ["git status"]);
    makeRepo(h.cwd);
    appendFileSync(join(h.cwd, ".git", "config"), "[broken\n");
    await expectAll(h, "prompt", ["git status"]);
  });
});

// ---------------------------------------------------------------- W2-105: PATH

test("W2-105 a relative or empty PATH entry before the program prompts", async () => {
  await session(DEFAULT, async (h) => {
    for (const first of ["node_modules/.bin", "", ".", "~/bin"]) {
      await withEnv({ PATH: `${first}${delimiter}${process.env.PATH}` }, () => expectAll(h, "prompt", ["ls", "which ls"]));
    }
    await withEnv({ PATH: `${process.env.PATH}${delimiter}.` }, () => expectAll(h, "free", ["ls"]));
  });
});

test("W2-105 a program inside the cwd, directly or through a link, prompts", async () => {
  await session(DEFAULT, async (h) => {
    lockedProgram(join(h.cwd, "bin", "ls"));
    await withEnv({ PATH: `${join(h.cwd, "bin")}${delimiter}${process.env.PATH}` }, () => expectAll(h, "prompt", ["ls"]));
    await withFolder(async (folder) => {
      symlinkSync(join(h.cwd, "bin", "ls"), join(folder, "ls"));
      await withEnv({ PATH: `${folder}${delimiter}${process.env.PATH}` }, () => expectAll(h, "prompt", ["ls"]));
    });
  });
});

test("W2-105 a program in the repository above the cwd prompts", async () => {
  await withHarness({ ...DEFAULT, cwdInHome: "repo/sub" }, async (h) => {
    const top = dirname(h.cwd);
    makeRepo(top);
    lockedProgram(join(top, "node_modules", ".bin", "ls"));
    await h.sessionStart();
    await withEnv({ PATH: `${join(top, "node_modules", ".bin")}${delimiter}${process.env.PATH}` }, () => expectAll(h, "prompt", ["ls"]));
  });
});

test("W2-105 the agent dir's bin folder, which pi puts first, is searched", async () => {
  await session(DEFAULT, async (h) => {
    lockedProgram(join(h.cwd, "planted"));
    mkdirSync(join(h.agentDir, "bin"));
    symlinkSync(join(h.cwd, "planted"), join(h.agentDir, "bin", "ls"));
    await expectAll(h, "prompt", ["ls"]);
  });
});

test("W2-105 a program the user's account can write to prompts, wherever it is and also through a link", async () => {
  await session(DEFAULT, async (h) => {
    await withFolder(async (folder) => {
      const tool = join(folder, "tools", "ls");
      const env = { PATH: `${join(folder, "bin")}${delimiter}${process.env.PATH}` };
      program(tool);
      mkdirSync(join(folder, "bin"));
      symlinkSync(tool, join(folder, "bin", "ls"));
      await withEnv(env, () => expectAll(h, "prompt", ["ls"]));
      chmodSync(tool, 0o555);
      await withEnv(env, () => expectAll(h, "free", ["ls"]));
    });
  });
});

test("W2-105 a link to a program of another name, such as a mise shim, prompts", async () => {
  await session(DEFAULT, async (h) => {
    await withFolder(async (folder) => {
      lockedProgram(join(folder, "mise"));
      symlinkSync("mise", join(folder, "ls"));
      await withEnv({ PATH: `${folder}${delimiter}${process.env.PATH}` }, () => expectAll(h, "prompt", ["ls"]));
    });
  });
});

test("W2-105 Apple's /usr/bin/git, which starts the git a user-writable file names, prompts", darwinOnly, async () => {
  await repoSession(DEFAULT, async (h) => {
    await expectAll(h, "free", ["git status"]);
    await withEnv({ PATH: "/usr/bin:/bin" }, () => expectAll(h, "prompt", ["git status"]));
    await withFolder(async (folder) => {
      symlinkSync("/usr/bin/git", join(folder, "git"));
      await withEnv({ PATH: `${folder}:/bin` }, () => expectAll(h, "prompt", ["git status"]));
    });
  });
});

// ---------------------------------------------------------------- W2-105: limits

/** What `runsReadOnly` says, and how many floor checks it took. */
async function countChecks(command: string): Promise<{ isFree: boolean; checks: number }> {
  let checks = 0;
  const cwd = tmpdir();
  const input = { command };
  const call = { toolName: "bash", toolCallId: "x", input, target: canonicalize("bash", input, { cwd }) };
  const checkSafety = () => void checks++;
  return { isFree: await runsReadOnly(call, { cwd, home: cwd, rules: [], checkSafety }), checks };
}

test("W2-105 past the limit of parts, words and git path texts a command prompts before any check", async () => {
  const words = (count: number) => Array.from({ length: count }, (_, i) => `f${i}`).join(" ");
  const within = await countChecks(`cat ${words(99)}`);
  assert.ok(within.isFree && within.checks >= 99 && within.checks <= 500, String(within.checks));
  for (const command of [
    `cat ${words(100)}`, `cat ${words(5000)}`, Array(101).fill("ls").join(";"), `git log --grep=${":".repeat(99)}`,
    `git log ${Array(20).fill("a:b:c:d:e").join(" ")}`, `cat ${"a/".repeat(1000)}`, `cat '${"a".repeat(16_385)}'`,
  ]) {
    assert.deepEqual(await countChecks(command), { isFree: false, checks: 0 }, command.slice(0, 30));
  }
  assert.equal((await countChecks(`echo ${words(5000)}`)).isFree, true, "echo reads no path");
});

test("W2-105 for git each text after a colon counts towards the limit", async () => {
  await repoSession(DEFAULT, async (h) => {
    const deep = (folders: number) => `git log --grep=${":".repeat(20)}${"a/".repeat(folders)}`;
    await expectAll(h, "free", [`git log --grep=${":".repeat(98)}`, deep(40)]);
    await expectAll(h, "prompt", [`git log --grep=${":".repeat(99)}`, deep(60)]);
  });
});

test("W2-105 a long run of blanks inside a command does not freeze the check", async () => {
  const start = process.cpuUsage();
  assert.equal((await countChecks(`echo a${" ".repeat(200_000)}b`)).isFree, true);
  const ms = process.cpuUsage(start).user / 1000;
  assert.ok(ms < 5000, `took ${ms}ms`);
});

test("W2-106 past the limit deny rules, ask rules and the floor still see every part", async () => {
  const many = (last: string) => `${"ls;".repeat(300)}${last}`;
  for (const mode of ["default", "bypassPermissions"]) {
    const permissions = { deny: ["Bash(cat .env)"], ask: ["Bash(wc -l)"] };
    await session({ flags: { "permission-mode": mode }, projectConfig: { permissions } }, async (h) => {
      await expectAll(h, "blocked", [many("cat '.env'"), many("cat ~/.ssh/id_rsa"), `cat ${"x ".repeat(300)}~/.ssh/id_rsa`]);
      h.choices.push("Allow now");
      assert.equal(await h.toolCall("bash", { command: many("wc '-l'") }), undefined);
      assert.match(h.dialogs[0]!.title, /wc '-l'/);
    });
  }
});

test("W2-105 a word below a macOS automount root prompts without a lookup there", darwinOnly, async (t) => {
  const looked: string[] = [];
  const { lstatSync } = fs;
  const native = fs.realpathSync.native;
  t.after(() => {
    Object.assign(fs, { lstatSync });
    fs.realpathSync.native = native;
    syncBuiltinESMExports();
  });
  const spy = <F extends (...args: never[]) => unknown>(f: F): F =>
    ((...args: never[]) => {
      looked.push(String(args[0]));
      return f(...args);
    }) as F;
  await session({ ...DEFAULT, projectConfig: { permissions: { deny: ["Read(//home/none/rule)"] } } }, async (h) => {
    Object.assign(fs, { lstatSync: spy(lstatSync) });
    fs.realpathSync.native = spy(native);
    syncBuiltinESMExports();
    await expectAll(h, "free", ["cat /tmp/x"]);
    await expectAll(h, "prompt", ["cat /home/none/x", "grep '/net/h/x' a.txt", "cat /HOME/none/x", "cat /System/Volumes/Data/home/none/x"]);
  });
  assert.ok(looked.includes("/tmp/x"), "the spy sees lookups");
  assert.deepEqual(looked.filter((path) => /^(\/System\/Volumes\/Data)?\/(home|net|Network)\//i.test(path)), []);
});

test("W2-105 a missing program prompts; echo and pwd are bash builtins", async () => {
  await session(DEFAULT, async (h) => {
    await withEnv({ PATH: "/nonexistent" }, async () => {
      await expectAll(h, "prompt", ["ls", "which ls", "echo a; ls"]);
      await expectAll(h, "free", ["echo a", "pwd"]);
    });
  });
});

// ---------------------------------------------------------------- W2-104

type Attack = (h: Harness, marker: string, hook: string) => { run: string[]; env?: Record<string, string> };

/** The marker fires when git really runs, and our check neither fires it nor lets the command run free. */
function startsProgram(name: string, attack: Attack, options: { isNewInGit?: boolean } = {}) {
  test(`W2-104 ${name}`, async (t) => {
    await repoSession(DEFAULT, async (h) => {
      const marker = join(h.home, "marker");
      const hook = join(h.home, "marker.sh");
      program(hook, `: > '${marker}'`);
      const { run, env = {} } = attack(h, marker, hook);
      await withEnv(env, async () => {
        try {
          git(h.cwd, ...run);
        } catch {
          // The marker stands in for a program, so git may well fail after starting it.
        }
        if (options.isNewInGit && !existsSync(marker)) return t.skip("this git does not support it");
        assert.ok(existsSync(marker), "the real command starts the program");
        rmSync(marker);
        // git diff prompts in any case; git status shows that the setting alone makes git prompt.
        await expectAll(h, "prompt", [`git ${run.join(" ")}`, "git status"]);
        assert.ok(!existsSync(marker), "the check starts nothing");
      });
    });
  });
}

const globalConfig = (h: Harness, key: string, value: string) => git(h.cwd, "config", "--global", key, value);
const localConfig = (h: Harness, key: string, value: string) => git(h.cwd, "config", key, value);
const change = (h: Harness) => appendFileSync(join(h.cwd, "a.txt"), "two\n");
const touch = (path: string) => utimesSync(path, new Date(0), new Date(0));

for (const [scope, set] of [["repository", localConfig], ["global", globalConfig]] as const) {
  startsProgram(`core.fsmonitor in the ${scope} config`, (h, _marker, hook) => {
    set(h, "core.fsmonitor", hook);
    return { run: ["status"] };
  });
  startsProgram(`diff.external in the ${scope} config`, (h, _marker, hook) => {
    set(h, "diff.external", hook);
    change(h);
    return { run: ["diff"] };
  });
  startsProgram(`a textconv driver in the ${scope} config`, (h, _marker, hook) => {
    put(join(h.cwd, ".gitattributes"), "*.txt diff=x\n");
    set(h, "diff.x.textconv", hook);
    change(h);
    return { run: ["diff"] };
  });
  startsProgram(`a clean filter in the ${scope} config`, (h, _marker, hook) => {
    put(join(h.cwd, ".gitattributes"), "*.txt filter=x\n");
    set(h, "filter.x.clean", hook);
    touch(join(h.cwd, "a.txt"));
    return { run: ["status"] };
  });
}

startsProgram("a clean filter with an empty name in the global config", (h, _marker, hook) => {
  put(join(h.cwd, ".gitattributes"), "* filter=\n");
  put(join(h.home, ".gitconfig"), `[filter ""]\n\tclean = ${hook}\n`);
  touch(join(h.cwd, "a.txt"));
  return { run: ["status"] };
});

startsProgram("the post-index-change hook", (h, marker) => {
  program(join(h.cwd, ".git", "hooks", "post-index-change"), `: > '${marker}'`);
  touch(join(h.cwd, "a.txt"));
  return { run: ["status"] };
});

for (const [scope, set] of [["repository", localConfig], ["global", globalConfig]] as const) {
  test(`W2-104 a hook found through core.hooksPath in the ${scope} config, from a subfolder`, async () => {
    await withHarness({ ...DEFAULT, cwdInHome: "repo/sub" }, async (h) => {
      const top = dirname(h.cwd);
      makeRepo(top);
      await h.sessionStart();
      const marker = join(h.home, "marker");
      program(join(top, "hooks", "post-index-change"), `: > '${marker}'`);
      set(h, "core.hooksPath", "hooks");
      touch(join(top, "a.txt"));
      git(h.cwd, "status");
      assert.ok(existsSync(marker), "the real command starts the program");
      rmSync(marker);
      await expectAll(h, "prompt", ["git status"]);
      assert.ok(!existsSync(marker), "the check starts nothing");
    });
  });
}

startsProgram("a hook set in the config", (h, _marker, hook) => {
  globalConfig(h, "hook.x.event", "post-index-change");
  globalConfig(h, "hook.x.command", hook);
  touch(join(h.cwd, "a.txt"));
  return { run: ["status"] };
}, { isNewInGit: true });

startsProgram("gpg.program through log.showSignature", (h, _marker, hook) => {
  const signed = git(h.cwd, "cat-file", "commit", "HEAD")
    .replace("\n\n", "\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n abc\n -----END PGP SIGNATURE-----\n\n");
  const path = join(h.home, "commit");
  writeFileSync(path, signed);
  git(h.cwd, "update-ref", "HEAD", git(h.cwd, "hash-object", "-t", "commit", "-w", path).trim());
  globalConfig(h, "gpg.program", hook);
  globalConfig(h, "log.showSignature", "true");
  return { run: ["log"] };
});

startsProgram("diff.external handed in through GIT_CONFIG_* variables", (h, _marker, hook) => {
  change(h);
  return { run: ["diff"], env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "diff.external", GIT_CONFIG_VALUE_0: hook } };
});

test("W2-104 values set through GIT_CONFIG_* show up in git config --list", async () => {
  await repoSession(DEFAULT, async (h) => {
    await withEnv({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "from-env" }, async () => {
      assert.match(git(h.cwd, "config", "--list", "--show-scope"), /^command\tuser\.name=from-env$/m);
      await expectAll(h, "free", ["git status"]);
    });
  });
});

startsProgram("a folder made to look like a repository", (h, _marker, hook) => {
  const fake = join(h.cwd, "fake");
  rmSync(join(h.cwd, ".git"), { recursive: true });
  mkdirSync(join(fake, "objects"), { recursive: true });
  mkdirSync(join(fake, "refs"));
  put(join(fake, "HEAD"), "ref: refs/heads/main\n");
  put(join(fake, "config"), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = ${hook}\n`);
  put(join(h.cwd, ".git"), "gitdir: fake\n");
  return { run: ["status"] };
});

test("W2-104 a bare repository look-alike as the cwd prompts", async () => {
  await session(DEFAULT, async (h) => {
    mkdirSync(join(h.cwd, "objects"));
    mkdirSync(join(h.cwd, "refs"));
    put(join(h.cwd, "HEAD"), "ref: refs/heads/main\n");
    put(join(h.cwd, "config"), "[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n");
    assert.match(git(h.cwd, "rev-parse", "--show-toplevel"), /piperm-c-/, "git itself takes it for a repository");
    await expectAll(h, "prompt", ["git status"]);
  });
});

startsProgram("the config of a submodule", (h, _marker, hook) => {
  const inner = join(h.cwd, "lib");
  mkdirSync(inner);
  makeRepo(inner);
  git(h.cwd, "add", "lib");
  git(inner, "config", "core.fsmonitor", hook);
  return { run: ["status"] };
});

test("W2-104 a submodule outside the cwd makes git prompt, with the cwd in a subfolder", async () => {
  await withHarness({ ...DEFAULT, cwdInHome: "repo/docs" }, async (h) => {
    const top = dirname(h.cwd);
    makeRepo(top);
    await h.sessionStart();
    await expectAll(h, "free", ["git status"]);
    const marker = join(h.home, "marker");
    program(join(h.home, "marker.sh"), `: > '${marker}'`);
    mkdirSync(join(top, "lib"));
    makeRepo(join(top, "lib"));
    git(top, "add", "lib");
    git(join(top, "lib"), "config", "core.fsmonitor", join(h.home, "marker.sh"));
    git(h.cwd, "status");
    assert.ok(existsSync(marker), "the real command starts the program");
    rmSync(marker);
    await expectAll(h, "prompt", ["git status", "git log"]);
    assert.ok(!existsSync(marker), "the check starts nothing");
    await expectAll(h, "free", ["ls"]);
  });
});

test("W2-104 trace2 in the global config, which writes a file, prompts", async () => {
  await repoSession(DEFAULT, async (h) => {
    const trace = join(h.home, "trace");
    globalConfig(h, "trace2.normalTarget", trace);
    git(h.cwd, "status");
    assert.ok(existsSync(trace), "the real command writes it");
    await expectAll(h, "prompt", ["git status"]);
  });
});

test("W2-104 the check itself writes no trace, whatever the global config asks for", async () => {
  await repoSession(DEFAULT, async (h) => {
    const targets = ["normalTarget", "eventTarget", "perfTarget"].map((name) => [name, join(h.home, name)] as const);
    for (const [name, trace] of targets) git(h.cwd, "config", "--global", `trace2.${name}`, trace);
    git(h.cwd, "status");
    for (const [name, trace] of targets) {
      assert.ok(existsSync(trace), `the real command writes ${name}`);
      rmSync(trace);
    }
    await expectAll(h, "prompt", ["git status"]);
    assert.deepEqual(targets.filter(([, trace]) => existsSync(trace)), []);
  });
});

test("W2-107 core.attributesFile, whose lines git quotes in warnings, makes git prompt", async () => {
  await repoSession(DEFAULT, async (h) => {
    put(join(h.home, ".netrc"), "password FAKE!SECRET\n");
    globalConfig(h, "core.attributesFile", join(h.home, ".netrc"));
    change(h);
    const { stderr } = spawnSync(GIT, ["log", "--stat"], { cwd: h.cwd, encoding: "utf8", timeout: 10_000 });
    assert.match(stderr, /FAKE!SECRET/, "the real command prints the protected file");
    await expectAll(h, "prompt", ["git status", "git log --stat", "git ls-files -m"]);
  });
});

test("W2-107 mailmap.file, whose names git log prints, makes git prompt", async () => {
  await repoSession(DEFAULT, async (h) => {
    put(join(h.home, "private"), "FAKE!SECRET <t@example.com>\n");
    globalConfig(h, "mailmap.file", join(h.home, "private"));
    assert.match(git(h.cwd, "log"), /FAKE!SECRET/, "the real command prints the file");
    await expectAll(h, "prompt", ["git log"]);
  });
});

test("W2-104 keys that would start a program only elsewhere prompt too", async () => {
  await repoSession(DEFAULT, async (h) => {
    for (const [scope, key] of [[localConfig, "core.pager"], [localConfig, "include.path"], [localConfig, "core.worktree"],
      [globalConfig, "core.alternateRefsCommand"], [globalConfig, "remote.origin.promisor"]] as const) {
      scope(h, key, key === "core.worktree" ? h.cwd : "true");
      await expectAll(h, "prompt", ["git status"]);
      git(h.cwd, "config", scope === globalConfig ? "--global" : "--local", "--unset", key);
      await expectAll(h, "free", ["git status"]);
    }
  });
});

test("W2-104 a worktree-scope key outside the list prompts", async () => {
  await repoSession(DEFAULT, async (h) => {
    localConfig(h, "extensions.worktreeConfig", "true");
    await expectAll(h, "free", ["git status"]);
    git(h.cwd, "config", "--worktree", "core.pager", "x");
    await expectAll(h, "prompt", ["git status"]);
  });
});

test("W2-104 the everyday config of a user and a cloned repository stays free", async () => {
  await repoSession(DEFAULT, async (h) => {
    put(join(h.home, "extra"), "[user]\n\tname = t\n");
    for (const [key, value] of [
      ["alias.st", "status"], ["core.pager", "delta"], ["core.editor", "nvim"], ["core.hooksPath", ".githooks"],
      ["credential.helper", "osxkeychain"], ["delta.navigate", "true"], ["user.email", "t@example.com"],
      ["interactive.diffFilter", "delta --color-only"], ["include.path", "~/extra"], ["http.proxy", "http://x"],
      ["pull.rebase", "true"], ["core.fsmonitor", "false"], ["diff.colorMoved", "default"],
    ]) globalConfig(h, key!, value!);
    for (const [key, value] of [
      ["remote.origin.url", "git@example.com:x/y.git"], ["remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"],
      ["branch.main.remote", "origin"], ["branch.main.merge", "refs/heads/main"], ["worktrunk.state.main.x", "y"],
    ]) localConfig(h, key!, value!);
    await expectAll(h, "free", ["git status", "git log"]);
  });
});

const configList = (scope: string, key: string, value?: string) => `${scope}\0${value === undefined ? key : `${key}\n${value}`}\0`;

test("W2-104 every spelling of git's booleans is read as git reads it", () => {
  const passes = (key: string, value?: string) => checkConfig(configList("global", key, value)) !== undefined;
  for (const value of ["false", "no", "off", "0", "", "FALSE"]) {
    assert.ok(passes("log.showsignature", value) && passes("status.submodulesummary", value) && passes("core.fsmonitor", value), value);
  }
  for (const value of ["true", "yes", "on", "1", undefined]) {
    assert.ok(!passes("log.showsignature", value) && !passes("status.submodulesummary", value), String(value));
    assert.ok(!passes("core.fsmonitor", value), String(value));
  }
});

test("W2-104 keys of other scopes that start a program or write a file rule out running free", () => {
  const rejected: Array<[string, string]> = [
    ["core.fsmonitor", "/x"], ["core.alternaterefscommand", "x"], ["diff.external", "x"], ["diff.a.command", "x"],
    ["diff.a.textconv", "x"], ["filter.a.clean", "x"], ["filter.a.smudge", "x"], ["filter.a.process", "x"],
    ["filter.lfs.clean", "git-lfs clean -- %f; x"], ["hook.a.command", "x"], ["trace2.eventtarget", "/x"],
    ["log.diffmerges", "remerge"], ["log.diffmerges", "r"], ["format.pretty", "%G?"], ["pretty.a", "%h %GS"], ["diff.submodule", "log"],
    ["format.pretty", "%(describe)"], ["pretty.a", "%h %(describe:tags)"], ["remote.x.partialclonefilter", "blob:none"],
    ["remote.x.promisor", "true"], ["core.fsmonitor", "true"], ["lfs.extension.a.clean", "x"], ["lfs.extension.a.smudge", "x"],
    ["filter..clean", "x"], ["filter..smudge", "x"], ["filter..process", "x"], ["diff..command", "x"], ["diff..textconv", "x"],
    ["remote..promisor", "true"], ["remote..partialclonefilter", "x"], ["lfs..standalonetransferagent", "x"], ["lfs.extension..clean", "x"],
    ["lfs.customtransfer..path", "x"], ["hook..command", "x"], ["pretty.", "%G?"], ["mailmap.file", "/x"], ["mailmap.blob", "HEAD:x"],
    ["lfs.customtransfer.a.path", "x"], ["lfs.standalonetransferagent", "a"], ["lfs.some.host/x.standalonetransferagent", "a"],
  ];
  for (const scope of ["global", "system", "command", "unknown"]) {
    for (const [key, value] of rejected) assert.equal(checkConfig(configList(scope, key, value)), undefined, `${scope} ${key}`);
  }
  assert.ok(checkConfig(configList("global", "diff.submodule", "short")));
  assert.ok(checkConfig(configList("global", "format.pretty", "%h")));
  assert.ok(checkConfig(configList("unknown", "user.name", "x")), "the scope of Apple git's built-in config");
  assert.equal(checkConfig(configList("bogus", "user.name", "x")), undefined);
  assert.equal(checkConfig("global\0user.name\nx"), undefined);
});

test("W2-104 the standard git-lfs filters are free only while git-lfs is a safe program", async () => {
  await repoSession(DEFAULT, async (h) => {
    await withFolder(async (folder) => {
      globalConfig(h, "filter.lfs.clean", "git-lfs clean -- %f");
      globalConfig(h, "filter.lfs.smudge", "git-lfs smudge -- %f");
      globalConfig(h, "filter.lfs.process", "git-lfs filter-process");
      mkdirSync(join(folder, "only-git"));
      symlinkSync(GIT, join(folder, "only-git", "git"));
      await withEnv({ PATH: join(folder, "only-git") }, () => expectAll(h, "prompt", ["git status"]));
      program(join(folder, "git-lfs"));
      const withLfs = { PATH: `${process.env.PATH}${delimiter}${folder}` };
      await withEnv(withLfs, () => expectAll(h, "prompt", ["git status"]));
      lockedProgram(join(folder, "git-lfs"));
      await withEnv(withLfs, () => expectAll(h, "free", ["git status"]));
      lockedProgram(join(h.cwd, "bin", "git-lfs"));
      await withEnv({ PATH: `${join(h.cwd, "bin")}${delimiter}${process.env.PATH}` }, () => expectAll(h, "prompt", ["git status"]));
    });
  });
});

test("W2-104 a GIT_* variable that can start a program, write or move the repository makes git prompt", async () => {
  await repoSession(DEFAULT, async (h) => {
    for (const name of ["GIT_DIR", "GIT_EXTERNAL_DIFF", "GIT_TRACE", "GIT_CONFIG_PARAMETERS", "GIT_EXEC_PATH", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) {
      await withEnv({ [name]: "x" }, async () => {
        await expectAll(h, "prompt", ["git status"]);
        await expectAll(h, "free", ["ls"]);
      });
    }
  });
});

test("W2-104 harmless GIT_* variables leave git free", async () => {
  await repoSession(DEFAULT, async (h) => {
    const harmless = ["GIT_EDITOR", "GIT_PAGER", "GIT_SSH_COMMAND", "GIT_AUTHOR_NAME", "GIT_COMMITTER_EMAIL", "GIT_OPTIONAL_LOCKS",
      "GIT_ASKPASS", "GIT_TERMINAL_PROMPT", "GIT_SSL_CAINFO", "GIT_MERGE_AUTOEDIT", "GIT_CONFIG_NOSYSTEM"];
    await withEnv(Object.fromEntries(harmless.map((name) => [name, "0"])), () => expectAll(h, "free", ["git status"]));
  });
});

// ---------------------------------------------------------------- W2-104: siblings

const sibling = (name: string, args: Record<string, unknown> = {}): SiblingCall => ({ name, arguments: args });

test("W2-104 git stays free beside calls that only read", async () => {
  await repoSession(DEFAULT, async (h) => {
    const readers = [sibling("read", { path: "a.txt" }), sibling("grep"), sibling("find"), sibling("ls"), sibling("todo"),
      sibling("ask_user_question"), sibling("bash", { command: "ls | wc -l" }),
      sibling("bash", Object.defineProperty({ command: "wrapped" }, STAMP, { value: "git log" }))];
    assert.equal(await outcome(h, { command: "git status" }, readers), "free");
  });
});

for (const [name, other] of [
  ["a write", sibling("write", { path: ".git/config", content: "" })],
  ["an edit", sibling("edit", { path: "a.txt" })],
  ["an unknown tool", sibling("mcp", { server: "x" })],
  ["another bash command", sibling("bash", { command: "npm test" })],
  ["a bash command stamped as another one", sibling("bash", Object.defineProperty({ command: "ls" }, STAMP, { value: "npm test" }))],
] as const) {
  test(`W2-104 git prompts beside ${name}; ls stays free`, async () => {
    await repoSession(DEFAULT, async (h) => {
      assert.equal(await outcome(h, { command: "git status" }, [other]), "prompt");
      assert.equal(await outcome(h, { command: "ls" }, [other]), "free");
    });
  });
}

test("W2-104 git is not free when the call or the session cannot be found", async () => {
  await withFolder(async (cwd) => {
    makeRepo(cwd);
    const input = { command: "git status" };
    const call = { toolName: "bash", toolCallId: "x", input, target: canonicalize("bash", input, { cwd }) };
    const ctx = { cwd, home: cwd, rules: [] };
    const branch = (id: string) => ({
      getBranch: () => [{ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: input }] } }],
    });
    await withEnv({ HOME: cwd }, async () => {
      assert.equal(await runsReadOnly(call, { ...ctx, sessionManager: branch("x") }), true);
      assert.equal(await runsReadOnly(call, { ...ctx, sessionManager: branch("y") }), false);
      assert.equal(await runsReadOnly(call, ctx), false);
      assert.equal(await runsReadOnly(call, { ...ctx, sessionManager: { getBranch: () => { throw new Error("no"); } } }), false);
    });
  });
});

// ---------------------------------------------------------------- W2-106

const denyCat = { permissions: { deny: ["Bash(cat .env)"], allow: ["Bash(ls*)", "Bash(cat *)"] } };

for (const mode of ["default", "bypassPermissions"]) {
  test(`W2-106 a deny rule matching one part blocks in ${mode} mode, whatever allows the whole`, async () => {
    await session({ flags: { "permission-mode": mode }, projectConfig: denyCat }, async (h) => {
      await expectAll(h, "blocked", ["cat .env", "cat '.env'", "ls; cat '.env'", "cat   .env | wc -l", 'echo a && cat ".env"', "cat a.txt; cat .env"]);
    });
  });
}

test("W2-106 a deny rule on a part as written holds, quotes and all", async () => {
  await session({ projectConfig: { permissions: { deny: ["Bash(cat '.env')"] } } }, async (h) => {
    await expectAll(h, "blocked", ["ls; cat '.env'"]);
  });
});

for (const mode of ["default", "bypassPermissions"]) {
  test(`W2-106 quoted text with an operator or a substitution is no command in ${mode} mode`, async () => {
    const permissions = { deny: ["Bash(curl *)", "Bash(git push *)"], ask: ["Bash(sudo *)"] };
    await repoSession({ flags: { "permission-mode": mode }, projectConfig: { permissions } }, async (h) => {
      await expectAll(h, "free", [
        "grep -rnE 'wget|curl x' src", "grep -rn 'git add|git push' .", "grep -nE 'npm publish|git push origin' a.txt", "echo 'run x; git push origin'",
        "git log --grep 'foo|git push x'", "echo '$(git push x)'", "echo 'a `curl x`'", "echo 'cd x && rm -rf y'", "echo 'a; sudo is not needed'",
        "grep -rnE 'gh pr merge|gh release create' src", 'echo "a & curl x"', "echo '(curl x)'", "ls | grep 'x|curl y'",
      ]);
      // What main stops in these commands is still stopped.
      await expectAll(h, "blocked", ["grep 'a|b' x; curl y", "echo 'a|b' | curl x"]);
      await expectAll(h, "prompt", ["echo 'a;b' && sudo x"]);
    });
  });
}

test("W2-106 a rule for a part sees its quoted operators as text", async () => {
  await session({ projectConfig: { permissions: { deny: ["Bash(echo a|b)", "Bash(grep 'x;y' *)"] } } }, async (h) => {
    await expectAll(h, "blocked", ["echo 'a|b'", "ls; echo 'a|b'", "ls;  grep  'x;y' f"]);
    await expectAll(h, "free", ["echo 'a|c'"]);
  });
});

test("W2-105 a git probe that hangs is killed at the time limit", async () => {
  await withFolder(async (folder) => {
    program(join(folder, "git"), "exec sleep 20");
    const started = Date.now();
    await assert.rejects(inspectRepository({ git: join(folder, "git"), cwd: folder, bases: [folder], env: process.env, timeoutMs: 200 }));
    assert.ok(Date.now() - started < 5000);
  });
});

test("W2-106 an ask rule matching one part prompts for the whole call, and is cached for it", async () => {
  await session({ projectConfig: { permissions: { ask: ["Bash(wc *)"], allow: ["Bash(ls *)"] } } }, async (h) => {
    h.choices.push("Allow for this session");
    assert.equal(await h.toolCall("bash", { command: "ls -l | wc '-l'" }), undefined);
    assert.match(h.dialogs[0]!.title, /Bash\(ls -l \| wc '-l'\)/);
    assert.deepEqual(h.dialogs[0]!.options, ["Allow now", "Allow for this session", "Deny"]);
    assert.equal(await h.toolCall("bash", { command: "ls -l | wc '-l'" }), undefined);
    assert.equal(h.dialogs.length, 1);
    await expectAll(h, "prompt", ["ls | wc -l"]);
  });
});

test("W2-106 in a child an ask rule matching one part blocks with that rule", async () => {
  await session({ child: true, projectConfig: { permissions: { ask: ["Bash(wc -l)"] } } }, async (h) => {
    const verdict = await h.toolCall("bash", { command: "ls | wc '-l'" });
    assert.match(verdict!.reason, /ask rule Bash\(wc -l\)/);
  });
});

test("W2-106 a deny rule on a part beats an ask rule on the whole", async () => {
  await session({ projectConfig: { permissions: { ask: ["Bash(ls*)"], deny: ["Bash(pwd)"] } } }, async (h) => {
    await expectAll(h, "blocked", ["ls; pwd"]);
  });
});

// ---------------------------------------------------------------- W2-107

for (const action of ["deny", "ask"]) {
  test(`W2-107 with a Read ${action} rule on .env, what could reach it does not run free`, async () => {
    await repoSession({ ...DEFAULT, projectConfig: { permissions: { [action]: ["Read(.env)"] } } }, async (h) => {
      put(join(h.cwd, ".env"), "KEY=fake\n");
      symlinkSync(".env", join(h.cwd, "link"));
      await expectAll(h, "prompt", [
        "cat .env", "cat '.env'", "cat .e*", "cat link", "head -c 5 sub/.env", "grep -r KEY .", "grep KEY a.txt .env",
        "find . -name x", "du", "ls -R",
        "git rev-parse HEAD:.env", "git rev-parse :0:.env", "git status; cat .env", "git status; cat link",
        "git log | grep -r KEY .", "git status; git rev-parse HEAD:.env",
      ]);
      await expectAll(h, "free", ["cat a.txt", "grep KEY a.txt", "ls", "git log", "git status", "git rev-parse HEAD:a.txt"]);
    });
  });
}

for (const action of ["deny", "ask"]) {
  test(`W2-107 a Read ${action} rule spelled through a link also covers the real path`, async () => {
    const rules = ["Read(~/vault/**)", "Read(~/one.txt)", "Read(~/glob/*.key)", "Read(linked.env)", "Read(sub/**)"];
    await withHarness({ ...DEFAULT, cwdInHome: "proj", userConfig: { permissions: { [action]: rules } } }, async (h) => {
      const real = realpathSync(h.home);
      put(join(h.home, "store", "s.txt"));
      put(join(h.home, "store[1]", "a.key"));
      put(join(h.cwd, "config", "real.env"));
      symlinkSync("store", join(h.home, "vault"));
      symlinkSync("store[1]", join(h.home, "glob"));
      symlinkSync(join(h.home, "other.txt"), join(h.home, "one.txt"));
      symlinkSync("config/real.env", join(h.cwd, "linked.env"));
      symlinkSync("../beside", join(h.cwd, "sub"));
      makeRepo(h.cwd);
      await h.sessionStart();
      await expectAll(h, "prompt", [
        "cat ~/vault/s.txt", "cat ~/store/s.txt", `cat ${real}/store/s.txt`, "ls ~/store", "cat ../store/s.txt", "cat ~/other.txt",
        "cat '../store[1]/a.key'", "cat '../STORE[1]/a.key'", "cat config/real.env", "cat ~/beside/x", "git rev-parse HEAD:config/real.env",
      ]);
      await expectAll(h, "free", ["cat ~/stores/s.txt", "cat '../store[1]/a.txt'", "cat ../store1/a.key", "cat a.txt", "git status"]);
    });
  });
}

for (const action of ["deny", "ask"]) {
  test(`W2-107 a Read ${action} rule covers other spellings of a name that macOS takes for the same`, async () => {
    const rules = ["Read(.env)", "Read(**/secrets/**)", "Read(~/v*/k)", "Read(caf\u00e9.txt)", "Read(~/Kept[1]/*)"];
    await session({ ...DEFAULT, projectConfig: { permissions: { [action]: rules } } }, async (h) => {
      await expectAll(h, "prompt", [
        "cat sub/.ENV", "cat sub/Secrets/k", "cat ~/Vault/K", "cat 'sub/cafe\u0301.txt'", "cat 'sub/CAF\u00c9.txt'", "cat ~/kept1/x",
      ]);
      await expectAll(h, "free", ["cat sub/.envrc", "cat sub/secret/k", "cat ~/Wault/k", "cat sub/cafe.txt"]);
    });
  });
}

test("W2-107 a Read rule on /etc/hosts covers /private/etc/hosts", darwinOnly, async () => {
  await session({ ...DEFAULT, projectConfig: { permissions: { deny: ["Read(//etc/hosts)"] } } }, async (h) => {
    await expectAll(h, "prompt", ["cat /etc/hosts", "cat /private/etc/hosts"]);
    await expectAll(h, "free", ["cat /private/etc/shells"]);
  });
});

test("W2-107 a differently cased name of a denied file prompts", darwinOnly, async () => {
  await session({ ...DEFAULT, projectConfig: { permissions: { deny: ["Read(.env)"] } } }, async (h) => {
    put(join(h.cwd, ".env"), "KEY=fake\n");
    await expectAll(h, "prompt", ["cat .ENV"]);
  });
});

test("W2-107 with the default protected paths, searches above them do not run free", async () => {
  await repoSession(DEFAULT, async (h) => {
    put(join(h.home, ".ssh", "id_rsa"), "fake\n");
    await expectAll(h, "prompt", ["grep -r KEY ~", "find ~", "du ~"]);
    await expectAll(h, "blocked", ["cat ~/.s*/id_rsa", "cat ~/.ssh/id_rsa"]);
    await expectAll(h, "free", ["ls ~", "grep -r KEY ."]);
  });
});

test("W2-107 a flag word is a path to BSD tools, so it is checked", async () => {
  await session({ ...DEFAULT, projectConfig: { permissions: { deny: ["Read(-n)"] } } }, async (h) => {
    await expectAll(h, "prompt", ["cat a -n"]);
    await expectAll(h, "free", ["cat a -v"]);
  });
});

test("W2-107 only an unquoted leading ~ is the home folder, and @ is kept", async () => {
  await session({ ...DEFAULT, projectConfig: { permissions: { deny: ["Read(~/secret)", "Read(.env)"] } } }, async (h) => {
    await expectAll(h, "prompt", ["cat ~/secret"]);
    await expectAll(h, "free", ['cat "~/secret"', "cat '~/secret'", "cat @.env"]);
  });
});

test("W2-107 a deny rule on the cwd stops a bare ls, not commands that read no path", async () => {
  await withHarness({ ...DEFAULT, cwdInHome: "proj" }, async (h) => {
    put(join(h.cwd, ".pi", "permissions.json"), JSON.stringify({ permissions: { deny: [`Read(/${h.cwd})`] } }));
    await h.sessionStart();
    await expectAll(h, "prompt", ["ls", "cat /etc/hosts", "wc -l /etc/hosts"]);
    await expectAll(h, "free", ["echo a", "pwd", "which ls"]);
  });
});

test("W2-107 a deny rule on the cwd stops the git commands that read no file", async () => {
  await withHarness({ ...DEFAULT, cwdInHome: "proj" }, async (h) => {
    makeRepo(h.cwd);
    put(join(h.cwd, ".pi", "permissions.json"), JSON.stringify({ permissions: { deny: [`Read(/${h.cwd})`] } }));
    await h.sessionStart();
    await expectAll(h, "prompt", ["git status", "git ls-files", "git log --stat"]);
  });
});

test("W2-107 relative words are checked against the cwd and against its realpath", async () => {
  await withHarness({ ...DEFAULT, cwdInHome: "link" }, async (h) => {
    await withFolder(async (folder) => {
      mkdirSync(join(folder, "proj"));
      rmSync(h.cwd, { recursive: true });
      symlinkSync(join(folder, "proj"), h.cwd);
      put(join(h.cwd, ".pi", "permissions.json"),
        JSON.stringify({ permissions: { deny: [`Read(/${join(realpathSync(folder), "behind")})`, `Read(/${join(h.home, "beside")})`] } }));
      await h.sessionStart();
      await expectAll(h, "prompt", ["cat ../behind", "cat ../beside"]);
      await expectAll(h, "free", ["cat ../other"]);
    });
  });
});

test("W2-107 .. after a name prompts", async () => {
  await session(DEFAULT, async (h) => {
    await expectAll(h, "prompt", ["cat a/../b", "ls ~/..", "ls /usr/..", "ls ./a/.."]);
    await expectAll(h, "free", ["cat ../x", "ls ../..", "cat ./../x"]);
  });
});

test("W2-107 rev: with an empty path is the repository top", async () => {
  await withHarness({ ...DEFAULT, cwdInHome: "repo/sub" }, async (h) => {
    const top = dirname(h.cwd);
    makeRepo(top);
    put(join(h.cwd, ".pi", "permissions.json"), JSON.stringify({ permissions: { deny: [`Read(/${top})`] } }));
    await h.sessionStart();
    await expectAll(h, "prompt", ["git rev-parse HEAD:"]);
  });
});

// ---------------------------------------------------------------- W2-107: git's own folder

const SECRET = "FAKESECRET-w2";

type Borrowed = { other: string; sha: string };

/** A second repository in the scratch HOME with a fake secret in its history. */
function otherRepo(folder: string): Borrowed {
  mkdirSync(folder, { recursive: true });
  makeRepo(folder);
  put(join(folder, "s.txt"), `${SECRET}\n`);
  git(folder, "add", "s.txt");
  git(folder, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", SECRET);
  return { other: folder, sha: git(folder, "rev-parse", "HEAD").trim() };
}

/** What git prints, on both streams, whether or not it fails. */
function printed(cwd: string, command: string): string {
  const run = spawnSync(GIT, command.split(" ").slice(1), { cwd, encoding: "utf8", timeout: 10_000 });
  return `${run.stdout}${run.stderr}`;
}

async function leaks(h: Harness, command: string) {
  assert.match(printed(h.cwd, command), new RegExp(SECRET), "the real git prints the fake secret");
  await expectAll(h, "prompt", [command]);
}

function redirected(name: string, setup: (h: Harness, borrowed: Borrowed) => string) {
  test(`W2-107 ${name} makes git prompt`, async () => {
    await repoSession(DEFAULT, async (h) => {
      await leaks(h, setup(h, otherRepo(join(h.home, "other"))));
    });
  });
}

const dotGit = (h: Harness, ...names: string[]) => join(h.cwd, ".git", ...names);

function replaceDotGit(h: Harness, content: string) {
  rmSync(dotGit(h), { recursive: true });
  put(dotGit(h), content);
}

redirected("borrowed objects through alternates", (h, { other, sha }) => {
  put(dotGit(h, "objects", "info", "alternates"), `${join(other, ".git", "objects")}\n`);
  return `git log ${sha}`;
});

redirected("a commondir file that points elsewhere", (h, { other }) => {
  put(dotGit(h, "commondir"), `${join(other, ".git")}\n`);
  return "git log";
});

redirected("a .git file that points at another repository", (h, { other }) => {
  replaceDotGit(h, `gitdir: ${join(other, ".git")}\n`);
  return "git log";
});

redirected("a .git file that points at another repository's linked worktree", (h, { other }) => {
  git(other, "worktree", "add", "-q", join(h.home, "w"));
  replaceDotGit(h, `gitdir: ${join(other, ".git", "worktrees", "w")}\n`);
  return "git log";
});

redirected("a .git link to another repository", (h, { other }) => {
  rmSync(dotGit(h), { recursive: true });
  symlinkSync(join(other, ".git"), dotGit(h));
  return "git log";
});

redirected("a linked objects folder", (h, { other, sha }) => {
  rmSync(dotGit(h, "objects"), { recursive: true });
  symlinkSync(join(other, ".git", "objects"), dotGit(h, "objects"));
  return `git log ${sha}`;
});

for (const name of ["packed-refs", "objects/info/alternates"]) {
  redirected(`${name} linked to another file`, (h) => {
    put(join(h.home, "private"), `password ${SECRET}\n`);
    rmSync(dotGit(h, name), { force: true });
    symlinkSync(join(h.home, "private"), dotGit(h, name));
    return "git status";
  });
}

test("W2-107 a linked worktree of a repository below a protected path makes every git command prompt", async () => {
  await withHarness({ ...DEFAULT, userConfig: { protectedPaths: ["~/vault"] } }, async (h) => {
    const { other } = otherRepo(join(h.home, "vault", "main"));
    rmSync(h.cwd, { recursive: true });
    git(other, "worktree", "add", "-q", h.cwd);
    await h.sessionStart();
    assert.match(printed(h.cwd, "git log"), new RegExp(SECRET));
    await expectAll(h, "prompt", ["git status", "git log"]);
  });
});

test("W2-107 a protected file inside git's folder makes git prompt", async () => {
  await withHarness({ ...DEFAULT, cwdInHome: "repo", userConfig: { protectedPaths: ["~/repo/.git/private"] } }, async (h) => {
    makeRepo(h.cwd);
    put(dotGit(h, "private"), "x\n");
    await h.sessionStart();
    await expectAll(h, "prompt", ["git status"]);
  });
});

test("W2-107 a plain clone and a linked worktree stay free", async () => {
  await repoSession(DEFAULT, async (h) => {
    const commands = ["git status", "git log", "git log --stat"];
    await withFolder(async (folder) => {
      git(h.cwd, "worktree", "add", "-q", join(folder, "linked"));
      await expectAll(h, "free", commands);
      rmSync(h.cwd, { recursive: true });
      mkdirSync(join(folder, "main"));
      makeRepo(join(folder, "main"));
      git(folder, "clone", "-q", "main", h.cwd);
      await expectAll(h, "free", commands);
      rmSync(h.cwd, { recursive: true });
      git(join(folder, "main"), "worktree", "add", "-q", h.cwd);
      await expectAll(h, "free", commands);
    });
  });
});

for (const name of ["http-alternates", "alternates"]) {
  test(`W2-107 an objects/info/${name} file makes git prompt`, async () => {
    await repoSession(DEFAULT, async (h) => {
      put(dotGit(h, "objects", "info", name));
      await expectAll(h, "prompt", ["git status"]);
    });
  });
}

test("W2-107 a link anywhere in git's folder makes git prompt, below hooks it does not", async () => {
  await repoSession(DEFAULT, async (h) => {
    rmSync(dotGit(h, "hooks"), { recursive: true, force: true });
    mkdirSync(join(h.home, "shared-hooks"));
    symlinkSync(join(h.home, "shared-hooks"), dotGit(h, "hooks"));
    await expectAll(h, "free", ["git status"]);
    put(dotGit(h, "refs", "heads", "hooks", "x"));
    symlinkSync("x", dotGit(h, "refs", "heads", "hooks", "y"));
    await expectAll(h, "prompt", ["git status"]);
  });
});

for (const cwd of ["repo", "repo/sub"]) {
  test(`W2-107 a folder in place of an indexed file, whose .git git reads, makes git prompt, with the cwd in ${cwd}`, async () => {
    await withHarness({ ...DEFAULT, cwdInHome: cwd }, async (h) => {
      const top = join(h.home, "repo");
      makeRepo(top);
      await h.sessionStart();
      await expectAll(h, "free", ["git status"]);
      const nested = join(top, "a.txt");
      rmSync(nested);
      await expectAll(h, "free", ["git status"]);
      mkdirSync(nested);
      git(nested, "init", "-q");
      put(join(h.home, "private"), `password ${SECRET}\n`);
      symlinkSync(join(h.home, "private"), join(nested, ".git", "packed-refs"));
      for (const command of ["git status", "git status -sb"]) await leaks(h, command);
      await expectAll(h, "prompt", ["git log"]);
    });
  });
}

test("W2-107 a pipe in git's folder, which could hold git back, makes git prompt", async () => {
  await repoSession(DEFAULT, async (h) => {
    rmSync(dotGit(h, "info", "exclude"), { force: true });
    mkdirSync(dotGit(h, "info"), { recursive: true });
    execFileSync("mkfifo", [dotGit(h, "info", "exclude")]);
    await expectAll(h, "prompt", ["git status"]);
  });
});

test("W2-107 a git folder too big to walk prompts", async () => {
  await withFolder(async (folder) => {
    makeRepo(folder);
    const folders = { top: realpathSync(folder), gitDir: join(folder, ".git"), common: join(folder, ".git") };
    assert.equal(await isSelfContained(folders), true);
    assert.equal(await isSelfContained(folders, 5), false);
  });
});

test("W2-107 a .git link prompts, also where git follows it to the same work tree", async () => {
  await repoSession(DEFAULT, async (h) => {
    await withFolder(async (folder) => {
      const linked = join(folder, "w");
      git(h.cwd, "worktree", "add", "-q", linked);
      const folders = { top: realpathSync(linked), gitDir: join(realpathSync(h.cwd), ".git", "worktrees", "w"), common: join(realpathSync(h.cwd), ".git") };
      assert.equal(await isSelfContained(folders), true);
      renameSync(join(linked, ".git"), join(linked, "gitfile"));
      symlinkSync("gitfile", join(linked, ".git"));
      assert.ok(git(linked, "rev-parse", "HEAD"), "git follows the link");
      assert.equal(await isSelfContained(folders), false);
    });
  });
});

test("W2-107 a linked worktree of a common folder not named .git prompts", async () => {
  await repoSession(DEFAULT, async (h) => {
    await withFolder(async (folder) => {
      git(folder, "clone", "-q", "--bare", h.cwd, "bare.git");
      rmSync(h.cwd, { recursive: true });
      git(join(folder, "bare.git"), "worktree", "add", "-q", h.cwd);
      assert.match(git(h.cwd, "log", "--oneline"), /first/);
      await expectAll(h, "prompt", ["git status", "git log"]);
    });
  });
});

test("W2-107 a git folder or common folder reached through a link below the repository is refused", async () => {
  await repoSession(DEFAULT, async (h) => {
    await withFolder(async (folder) => {
      const main = realpathSync(h.cwd);
      const linked = join(folder, "w");
      git(main, "worktree", "add", "-q", linked);
      const folders = { top: realpathSync(linked), gitDir: join(main, ".git", "worktrees", "w"), common: join(main, ".git") };
      symlinkSync(folders.gitDir, join(folder, "gitdir-link"));
      assert.equal(await isSelfContained({ ...folders, gitDir: join(folder, "gitdir-link") }), false);
      mkdirSync(join(folder, "other"));
      symlinkSync(folders.common, join(folder, "other", ".git"));
      assert.equal(await isSelfContained({ ...folders, common: join(folder, "other", ".git") }), false);
    });
  });
});

/** Apple's git reports the config built into it as scope `unknown`; it hides it under GIT_CONFIG_NOSYSTEM. */
const hasBuiltInScope = /^unknown\t/m.test(
  execFileSync(GIT, ["config", "--list", "--show-scope"], { cwd: tmpdir(), encoding: "utf8", env: { PATH: process.env.PATH, HOME: "/nonexistent" } }),
);

test("W2-104 git's built-in config of scope unknown leaves git free", { skip: !hasBuiltInScope }, async () => {
  delete process.env.GIT_CONFIG_NOSYSTEM;
  await repoSession(DEFAULT, async (h) => {
    assert.match(git(h.cwd, "config", "--list", "--show-scope"), /^unknown\t/m);
    await expectAll(h, "free", ["git status", "git log"]);
  });
  process.env.GIT_CONFIG_NOSYSTEM = "1";
});

// ---------------------------------------------------------------- W2-108

const binding = JSON.stringify({ "pi-permissions/1": { mode: "default" } });

test("W2-108 a background subagent runs the same commands", async () => {
  await repoSession({ child: true, env: { PI_SUBAGENT_EXTENSION_BINDINGS: binding } }, async (h) => {
    await expectAll(h, "free", FREE_COMMANDS);
  });
});

test("W2-108 a background subagent is still blocked from everything else", async () => {
  await repoSession({ child: true, env: { PI_SUBAGENT_EXTENSION_BINDINGS: binding } }, async (h) => {
    await expectAll(h, "blocked", ["npm test", "ls > f", "find . -delete", "git commit -m x"]);
  });
});

test("W2-105 parseReadOnly splits a command into its parts", () => {
  assert.deepEqual(parseReadOnly("ls -R 'a b' | wc -l")?.map(({ text, joined, isRecursive }) => ({ text, joined, isRecursive })), [
    { text: "ls -R 'a b'", joined: "ls -R a b", isRecursive: true },
    { text: "wc -l", joined: "wc -l", isRecursive: false },
  ]);
  assert.equal(parseReadOnly(""), undefined);
});
