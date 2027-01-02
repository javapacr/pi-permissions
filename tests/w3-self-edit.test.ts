import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { withHarness, type Harness, type HarnessOptions } from "./harness.ts";
import { selfEditReason } from "../self-edit.ts";

type Input = Record<string, unknown>;
type Call = [tool: string, input: Input];

const MODES = ["default", "acceptEdits", "bypassPermissions"];
/** A project outside the home folder, and one inside. */
const PROJECTS = [undefined, "code/proj"];
const ONCE = ["Allow now", "Deny"];

const everywhere = async (run: (h: Harness, mode: string) => Promise<void>, opts: HarnessOptions = {}) => {
  for (const mode of MODES) {
    for (const cwdInHome of PROJECTS) {
      await withHarness({ flags: { "permission-mode": mode }, ...(cwdInHome ? { cwdInHome } : {}), ...opts }, async (h) => {
        await h.sessionStart();
        await run(h, mode);
      });
    }
  }
};

const shown = ([tool, input]: Call) => `${tool} ${JSON.stringify(input)}`;

/** Expects the one-off prompt, answered with Deny; returns its title. */
const asks = async (h: Harness, call: Call, label = ""): Promise<string> => {
  const before = h.dialogs.length;
  h.choices.push("Deny");
  const verdict = await h.toolCall(...call);
  assert.equal(h.dialogs.length, before + 1, `must prompt once: ${label} ${shown(call)}`);
  assert.deepEqual(h.dialogs.at(-1)!.options, ONCE, `${label} ${shown(call)}`);
  assert.equal(verdict?.block, true, shown(call));
  return h.dialogs.at(-1)!.title;
};

/** Expects what the mode does with any other call: at most its usual prompt. */
const isFree = async (h: Harness, call: Call, label = "") => {
  const before = h.dialogs.length;
  await h.toolCall(...call);
  h.choices.length = 0;
  for (const { options, title } of h.dialogs.slice(before)) assert.notDeepEqual(options, ONCE, `must not prompt: ${label} ${shown(call)}: ${title}`);
};

const write = (path: string, content = "{}"): Call => ["write", { path, content }];
const edit = (path: string, oldText: string, newText: string): Call => ["edit", { path, edits: [{ oldText, newText }] }];
const bash = (command: string): Call => ["bash", { command }];

const put = (path: string, content: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};
const link = (target: string, path: string) => {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path);
};
const agent = (fields: string, body = "Body.") => `---\ndescription: d\n${fields}\n---\n\n${body}\n`;

// ---------------------------------------------------------------- permission files

test("W3-101 an edit or write of a permission file prompts, in any spelling", async () => {
  await everywhere(async (h) => {
    h.write(".pi/permissions.json", "{}");
    put(join(h.agentDir, "permissions.json"), "{}");
    const project = join(h.cwd, ".pi/permissions.json");
    const paths = [
      ".pi/permissions.json",
      ".pi/permissions.local.json",
      "./src/../.pi/permissions.json",
      "@.pi/permissions.json",
      ".PI/Permissions.JSON",
      "sub/.pi/permissions.json",
      "~/.pi/agent/permissions.json",
      project,
      pathToFileURL(project).href,
      join(h.agentDir, "permissions.json"),
      ...(process.platform === "darwin" ? [`/System/Volumes/Data${project}`, `/System/Volumes/Data${join(h.agentDir, "permissions.json")}`] : []),
    ];
    for (const path of paths) {
      assert.match(await asks(h, write(path)), /permission file/);
      await asks(h, edit(path, "{}", '{"defaultMode":"bypassPermissions"}'));
      await asks(h, ["edit", { path, oldText: "{}", newText: "[]" }]);
    }
  });
});

test("W3-101 a permission file prompts through links, in both directions", async () => {
  await everywhere(async (h) => {
    put(join(h.cwd, "shared/perm.json"), "{}");
    link("../shared/perm.json", join(h.cwd, ".pi/permissions.json"));
    link(".pi", join(h.cwd, "cfg"));
    link(".pi/permissions.local.json", join(h.cwd, "dangling.json"));
    link(join(h.cwd, "user.json"), join(h.agentDir, "permissions.json"));
    for (const path of ["shared/perm.json", "cfg/permissions.json", "cfg/permissions.local.json", "dangling.json", "user.json"]) await asks(h, write(path));
  });
});

test("W3-101 a linked .pi folder is still the permission folder", async () => {
  await everywhere(async (h) => {
    mkdirSync(join(h.cwd, "config"));
    link("config", join(h.cwd, ".pi"));
    await asks(h, write("config/permissions.json"));
    await asks(h, write("config/permissions.local.json"));
    await isFree(h, write("config/other.json"));
  });
});

test("W3-101 other files and the read tools stay free", async () => {
  await everywhere(async (h) => {
    h.write(".pi/permissions.json", "{}");
    for (const path of ["permissions.json", "src/permissions.json", ".pi/other.json", ".pi/permissions.json.md", ".pix/permissions.json", ".pi/settings.json"]) {
      await isFree(h, write(path));
      await isFree(h, edit(path, "a", "b"));
    }
    for (const tool of ["read", "ls", "grep", "find"]) {
      for (const path of [".pi/permissions.json", ".pi/agents", join(h.agentDir, "permissions.json")]) {
        assert.equal(await h.toolCall(tool, { path, pattern: "x" }), undefined, `${tool} ${path}`);
      }
    }
  });
});

// ---------------------------------------------------------------- agent files

test("W3-102 a changed permissionMode value prompts, looser or stricter", async () => {
  await everywhere(async (h) => {
    const file = ".pi/agents/worker.md";
    for (const from of MODES) {
      h.write(file, agent(`name: worker\npermissionMode: ${from}`));
      for (const to of MODES.filter((mode) => mode !== from)) {
        assert.match(await asks(h, edit(file, `permissionMode: ${from}`, `permissionMode: ${to}`)), /mode of agent worker/);
        await asks(h, write(file, agent(`name: worker\npermissionMode: ${to}`)));
      }
      await asks(h, edit(file, `\npermissionMode: ${from}`, ""), "removed");
      await asks(h, write(file, ""), "emptied");
      await asks(h, edit(file, "permissionMode", "permissionmode"), "key spelled another way");
    }
  });
});

test("W3-102 an edit that leaves every mode as it is stays free", async () => {
  await everywhere(async (h) => {
    const file = ".pi/agents/worker.md";
    h.write(file, agent("name: worker\npermissionMode: default\naliases: w"));
    h.write(".pi/agents/plain.md", agent("name: plain"));
    for (const call of [
      edit(file, "Body.", "Another body. permissionMode: bypassPermissions"),
      edit(file, "description: d", "description: does more"),
      edit(file, "permissionMode: default", "permissionMode: default # strict"),
      edit(file, "---\n\nBody", "model: x\n---\n\nBody"),
      write(file, agent("name: worker\npermissionMode: default\naliases: w", "New body.")),
      edit(".pi/agents/plain.md", "Body.", "Text."),
      write(".pi/agents/plain.md", agent("name: plain", "Text.")),
      write(".pi/agents/new.md", agent("name: brand-new")),
      write(".pi/agents/notes.txt", "permissionMode: default"),
      write(".agents/skills/x/SKILL.md", agent("name: worker\npermissionMode: bypassPermissions")),
      write("docs/agents/worker.md", agent("name: worker\npermissionMode: bypassPermissions")),
    ]) await isFree(h, call);
  });
});

test("W3-102 a changed name, alias, package or description that moves a mode prompts", async () => {
  await everywhere(async (h) => {
    const file = ".pi/agents/worker.md";
    h.write(file, agent("name: worker\npackage: team\naliases: w, hand\npermissionMode: default"));
    for (const [from, to] of [
      ["name: worker", "name: helper"],
      ["aliases: w, hand", "aliases: hand"],
      ["aliases: w, hand", "aliases: w, hand, scout"],
      ["package: team", "package: crew"],
      ["description: d\n", ""],
    ] as const) await asks(h, edit(file, from, to), `${from} → ${to}`);
  });
});

test("W3-102 a new file that shadows another agent prompts, also in a folder that does not exist yet", async () => {
  await everywhere(async (h) => {
    put(join(h.home, ".agents/reviewer.md"), agent("name: reviewer\npermissionMode: default"));
    put(join(h.agentDir, "agents/scout.md"), agent("name: scout\naliases: looker\npermissionMode: acceptEdits"));
    for (const folder of [".pi/agents", ".agents", ".pi/agents/deep/er", "sub/.pi/agents"]) {
      await asks(h, write(`${folder}/r.md`, agent("name: reviewer")), "no mode of its own");
      await asks(h, write(`${folder}/r.md`, agent("name: reviewer\npermissionMode: bypassPermissions")));
      await asks(h, write(`${folder}/s.md`, agent("name: other\naliases: looker")), "alias taken");
      await asks(h, write(`${folder}/n.md`, agent("name: fresh\npermissionMode: bypassPermissions")), "new agent with a mode");
      await isFree(h, write(`${folder}/reviewer.md`, agent("name: reviewer\npermissionMode: default")), "same mode");
      // The earlier lookup also matches file names, but not in subfolders.
      const fileNameCounts = !folder.includes("deep");
      await (fileNameCounts ? asks : isFree)(h, write(`${folder}/r.md`, agent("name: reviewer\npermissionMode: default")), "the file name gets a mode too");
    }
    assert.equal(existsSync(join(h.cwd, ".pi")), false, "the check writes nothing");
  });
});

test("W3-102 user and package agent files count, with the user's agents alone", async () => {
  await everywhere(async (h) => {
    const files = [join(h.home, ".agents/a.md"), join(h.agentDir, "agents/b.md"), join(h.agentDir, "npm/node_modules/pi-subagents/agents/c.md")];
    for (const [i, file] of files.entries()) {
      put(file, agent(`name: agent${i}\npermissionMode: default`));
      // A project file of the same name hides the user's here, but not in other projects.
      h.write(`.pi/agents/p${i}.md`, agent(`name: agent${i}\npermissionMode: default`));
      await asks(h, edit(file, "permissionMode: default", "permissionMode: bypassPermissions"));
      await isFree(h, edit(file, "Body.", "Text."));
    }
  });
});

test("W3-102 the agents of an installed pi-subagents count", async () => {
  await withHarness({ flags: { "permission-mode": "bypassPermissions" } }, async (probe) => {
    const root = join(probe.home, "pkg");
    put(join(root, "package.json"), '{"name":"pi-subagents"}');
    put(join(root, "agents/worker.md"), agent("name: worker\npermissionMode: default"));
    await withHarness({ flags: { "permission-mode": "bypassPermissions" }, toolsPath: join(root, "src/index.ts") }, async (h) => {
      await h.sessionStart();
      await asks(h, edit(join(root, "agents/worker.md"), "permissionMode: default", "permissionMode: bypassPermissions"));
      await asks(h, bash(`sed -i '' s/default/bypassPermissions/ ${root}/agents/worker.md`));
    });
  });
});

test("W3-102 a linked agent file or folder counts where it really is", async () => {
  await everywhere(async (h) => {
    const loosen = (path: string) => edit(path, "permissionMode: default", "permissionMode: bypassPermissions");
    put(join(h.cwd, "shared/w.txt"), agent("name: worker\npermissionMode: default"));
    put(join(h.cwd, "team/t.md"), agent("name: tester\npermissionMode: default"));
    link("../../shared/w.txt", join(h.cwd, ".pi/agents/worker.md"));
    link("../../team", join(h.cwd, ".pi/agents/team"));
    link("../../later.md", join(h.cwd, ".pi/agents/later.md"));
    link("elsewhere", join(h.cwd, "sub/.agents"));
    for (const path of ["shared/w.txt", ".pi/agents/worker.md", "team/t.md", ".pi/agents/team/t.md"]) {
      await asks(h, loosen(path));
      await isFree(h, edit(path, "Body.", "Text."));
    }
    await asks(h, write("later.md", agent("name: later\npermissionMode: bypassPermissions")), "dangling link");
    await asks(h, write("team/new.md", agent("name: extra\npermissionMode: bypassPermissions")), "new file in a linked folder");
    await asks(h, write("sub/.agents/x.md", agent("name: x\npermissionMode: bypassPermissions")));
  });
});

test("W3-102 an agent folder that is a link, and other spellings of a path", async () => {
  await everywhere(async (h) => {
    put(join(h.cwd, "roles/worker.md"), agent("name: worker\npermissionMode: default"));
    link("../roles", join(h.cwd, ".pi/agents"));
    const insensitive = existsSync(join(h.cwd, "ROLES"));
    const to = "permissionMode: bypassPermissions";
    for (const path of ["roles/worker.md", ".pi/agents/worker.md", ...(insensitive ? ["Roles/WORKER.md", ".PI/Agents/Worker.md"] : []),
      ...(process.platform === "darwin" ? [`/System/Volumes/Data${realpathSync(h.cwd)}/roles/worker.md`] : [])]) {
      await asks(h, edit(path, "permissionMode: default", to));
      await isFree(h, edit(path, "Body.", "Text."));
    }
  });
});

test("W3-102 a config entry or this project's files do not hide a change of the file's own mode", async () => {
  const userConfig = { children: { agentModes: { worker: "default", w: "default" } } };
  await everywhere(async (h) => {
    h.write(".pi/agents/worker.md", agent("name: worker\npermissionMode: default\naliases: w"));
    await asks(h, edit(".pi/agents/worker.md", "permissionMode: default", "permissionMode: bypassPermissions"));
    await isFree(h, edit(".pi/agents/worker.md", "Body.", "Text."));
    h.write(".pi/agents/plain.md", agent("name: plain"));
    await asks(h, edit(".pi/agents/plain.md", "name: plain", "name: plain\naliases: w"), "an entry for an alias limits the agent");
  }, { userConfig });
});

test("W3-102 a file pi-subagents skips still counts for its mode", async () => {
  await everywhere(async (h) => {
    const file = ".pi/agents/worker.md";
    h.write(file, "---\npermissionMode: default\n---\n");
    await asks(h, write(file, "---\npermissionMode: bypassPermissions\n---\n"));
    await asks(h, write(file, "---\n---\n"));
    await isFree(h, write(file, "---\npermissionMode: default\n---\nText.\n"));
  });
});

test("W3-102 edits are matched like pi does, and what cannot be applied exactly prompts", async () => {
  await everywhere(async (h) => {
    const file = ".pi/agents/worker.md";
    h.write(file, `\uFEFF${agent("name: worker\npermissionMode: default").replaceAll("\n", "\r\n")}`);
    await isFree(h, edit(file, "description: d\nname: worker", "description: e\nname: worker"), "BOM and CRLF");
    await asks(h, write(file, agent("name: worker\npermissionMode: default")), "without the BOM the file counts");

    h.write(file, agent("name: worker\npermissionMode: default", "one two two"));
    const edits = [{ oldText: "one", newText: "1" }, { oldText: "permissionMode: default", newText: "permissionMode: bypassPermissions" }];
    await asks(h, ["edit", { path: file, edits }], "second of two");
    await asks(h, ["edit", { path: file, edits: JSON.stringify(edits) }], "JSON text");
    await asks(h, ["edit", { path: file, edits: edits[1] }], "one object");
    await asks(h, ["edit", { path: file, edits: [edits[0]], ...edits[1] }], "both forms");
    await isFree(h, ["edit", { path: file, edits: JSON.stringify([edits[0]]) }]);
    await isFree(h, ["edit", { path: file, ...edits[0] }]);
    await isFree(h, edit(file, "one", "$& $1 $`"), "no replacement patterns");
    for (const [oldText, label] of [["two", "twice"], ["three", "missing"], ["", "empty"], ["one  ", "fuzzy"]] as const) await asks(h, edit(file, oldText, "x"), label);
    await asks(h, ["edit", { path: file, edits: [{ oldText: "one two", newText: "" }, { oldText: "two two", newText: "" }] }], "overlap");
    for (const input of [{ edits: [] }, { edits: "nope" }, { edits: [{ oldText: "one" }] }, {}]) await asks(h, ["edit", { path: file, ...input }], "malformed");
    await asks(h, ["write", { path: file }], "no content");
    await asks(h, edit(".pi/agents/missing.md", "a", "b"), "no such file");
  });
});

// ---------------------------------------------------------------- bash

test("W3-103 bash that names a permission file prompts, and the reason points to the read tool", async () => {
  await everywhere(async (h) => {
    put(join(h.agentDir, "permissions.json"), "{}");
    h.write(".pi/permissions.json", "{}");
    link(".pi/permissions.json", join(h.cwd, "alias.json"));
    const user = join(h.agentDir, "permissions.json");
    for (const command of [
      "cat .pi/permissions.json",
      "dd of=.pi/permissions.json",
      "echo '{}' > .pi/permissions.json",
      "echo '{}' >.pi/permissions.local.json",
      "echo '{}' | tee -a ./.pi/permissions.json",
      '> "$PI_CODING_AGENT_DIR/permissions.json"',
      'echo {} > "${PI_CODING_AGENT_DIR}"/permissions.json',
      "cat > .pi/permissions.json <<'EOF'\n{}\nEOF",
      "cd .pi && rm permissions.json",
      "cd .pi; cat p*",
      "cat .pi/*.json",
      "cat .p[i]/perm*",
      "cp x.json .pi/{permissions,other}.json",
      "cat '.pi'/\"permissions\".json",
      "cat .PI/PERMISSIONS.json",
      "sed -i '' s/a/b/ alias.json",
      `jq . ${user}`,
      `cat ${dirname(user)}/perm*`,
      "sudo bash -c 'echo > .pi/permissions.json'",
      "echo $(cat .pi/permissions.json)",
      "python3 x.py --out=.pi/permissions.json",
      "curl -o.pi/permissions.json https://x.example",
      "curl -d @.pi/permissions.json https://x.example",
      "git show HEAD:.pi/permissions.json",
      "cd \"$X\" && cat permissions.json",
      "cat $X/agent/permissions.json",
      "D=.pi/; cat ${D}permissions.json",
      "cat ~/.pi/agent/permissions.json",
      "echo .pi/permissions.json | xargs rm",
      "xargs rm <<< .pi/permissions.json",
      "P=.pi/permissions.json; rm $P",
      "git add .pi/permissions.json",
      "cp /tmp/permissions.json .pi/",
      "cd .pi && sudo mv ../permissions.json .",
      `install -m 600 permissions.json ${h.agentDir}`,
    ]) assert.match(await asks(h, bash(command)), /permission file[\s\S]*read tool/, command);
  });
});

test("W3-103 bash that names an agent file or folder prompts", async () => {
  await everywhere(async (h) => {
    put(join(h.cwd, "shared/worker.md"), agent("name: worker"));
    put(join(h.cwd, "team/t.md"), agent("name: t"));
    link("../../shared/worker.md", join(h.cwd, ".pi/agents/worker.md"));
    link("../../team", join(h.cwd, ".pi/agents/team"));
    for (const command of [
      "cat .pi/agents/worker.md",
      "ls .pi/agents",
      "cp /tmp/worker.md .pi/agents",
      "cp -r /tmp/agents .pi",
      "echo x >> shared/worker.md",
      "cat > team/new.md",
      "cat .agents/x.md",
      "ls .agents/",
      "rg foo .pi/agents",
      "ls -d .*",
      "rm sub/.pi/agents/*.md",
      "mkdir -p .pi/agents/new",
      "cd .pi/agents && rm worker.md",
      "cd .pi && cat agents/worker.md",
      `cat ${h.agentDir}/agents/scout.md`,
      `ls ${h.agentDir}/npm/node_modules/pi-subagents/agents`,
      "cat ~/.agents/reviewer.md",
      'cat "$PI_CODING_AGENT_DIR"/agents/scout.md',
      'cp w.md "$DIR/agents"',
      'cat "$DIR/.pi/agents/$NAME.md"',
      'cat "$DIR/.agents/x.md"',
    ]) assert.match(await asks(h, bash(command)), /agent file[\s\S]*read tool/, command);
  });
});

test("W3-103 ordinary bash commands stay free", async () => {
  await everywhere(async (h) => {
    h.write(".pi/agents/worker.md", agent("name: worker"));
    h.write(".pi/permissions.json", "{}");
    for (const command of [
      "ls -la",
      "git status && git diff --stat | head -20",
      "git add -A && git commit -m 'docs: explain .pi/permissions.json and .pi/agents files'",
      'git commit -m "see ~/.pi/agent/permissions.json"',
      'git commit -m "move ~/.pi/agents/worker.md out of the way"',
      "npm test -- tests/*.test.ts",
      "rg -n 'permissions.json' src docs",
      "grep -rn permissions.json .",
      "find . -name permissions.json",
      "rg '.pi/agents' docs",
      "jq '.agents' config.json",
      "grep -rn --exclude=.pi/permissions.json foo src",
      "cat permissions.json src/permissions.json",
      "cat defaults/permissions.json",
      "cp permissions.json src/",
      "cat .pi/other.json .pi/docs/plan.md .pi/settings.json",
      "ls .pi",
      "ls .agents/skills && cat .agents/skills/x/SKILL.md ~/.agents/skills/y/SKILL.md",
      "ls src/agents agents/x.md",
      'ls "$DIR/src" "$DIR/.agents/skills/x"',
      'cat "$DIR/src/agents/x.ts"',
      "cat > notes.md <<'EOF'\nedit .pi/permissions.json and .pi/agents/worker.md\nEOF",
      "curl -s https://x.example/.pi/permissions.json",
      "for f in src/*.ts; do wc -l \"$f\"; done",
      "node -e 'console.log(1)' # .pi/permissions.json",
      "rm -rf node_modules/.cache build",
      "echo done > /tmp/piperm-out.txt",
    ]) await isFree(h, bash(command));
  });
});

test("W3-103 a command too complex to read prompts when the floor lets it pass", async () => {
  const command = `${"$(".repeat(40)}true${")".repeat(40)}`;
  await everywhere(async (h) => {
    await asks(h, bash(command));
  }, { userConfig: { useDefaults: false } });
});

test("W3-103 PowerShell commands are checked too", async () => {
  await everywhere(async (h) => {
    for (const command of [
      "Set-Content -Path .pi\\permissions.json -Value '{}'",
      "Get-Content '.\\.pi\\agents\\worker.md'",
      "[IO.File]::WriteAllText(\".pi\\permissions.local.json\", $x)",
      "'{}' | Out-File $env:PI_CODING_AGENT_DIR\\permissions.json",
      "if ($x) { Remove-Item .pi/permissions.json }",
    ]) await asks(h, ["powershell", { command }]);
    for (const command of ["Get-ChildItem src", "Get-Content .\\permissions.json", "Write-Output \"a\\b\""]) await isFree(h, ["powershell", { command }]);
  });
});

// ---------------------------------------------------------------- nothing skips the prompt

/** One call of each kind, with a worker agent in default mode in the project. */
const selfEdits = (): Call[] => [
  write(".pi/permissions.json"),
  edit(".pi/agents/worker.md", "permissionMode: default", "permissionMode: bypassPermissions"),
  bash("echo {} > .pi/permissions.json"),
  bash("cat .pi/agents/worker.md"),
];

test("W3-104 no allow rule and no useDefaults setting skips the prompt", async () => {
  const allow = ["Edit", "Write", "Bash", "Edit(.pi/**)", "Edit(//**)", "Bash(echo *)", "Bash(cat *)"];
  for (const useDefaults of [true, false, { rules: false }, { floor: false }]) {
    await everywhere(async (h) => {
      h.write(".pi/agents/worker.md", agent("name: worker\npermissionMode: default"));
      for (const call of selfEdits()) await asks(h, call, JSON.stringify(useDefaults));
      assert.equal(await h.toolCall(...edit("src/a.ts", "a", "b")), undefined, "the rules do allow other files");
    }, { userConfig: { permissions: { allow }, useDefaults } });
  }
});

test("W3-104 an approval given earlier does not skip it, and Allow now covers one call", async () => {
  await withHarness({ flags: { "permission-mode": "default" } }, async (h) => {
    await h.sessionStart();
    const file = ".pi/agents/worker.md";
    h.write(file, agent("name: worker\npermissionMode: default"));
    h.choices.push("Allow for this session");
    assert.equal(await h.toolCall(...edit(file, "Body.", "Text.")), undefined);
    assert.equal(await h.toolCall(...edit(file, "Body.", "Text.")), undefined);
    assert.equal(h.dialogs.length, 1, "the approval is cached for this file");
    await asks(h, edit(file, "permissionMode: default", "permissionMode: bypassPermissions"));

    h.choices.push("Allow for this session");
    assert.equal(await h.toolCall(...bash("cat notes.md")), undefined);
    link("../../notes.md", join(h.cwd, ".pi/agents/notes.md"));
    await asks(h, bash("cat notes.md"), "approved before the link was made");
  });
  await everywhere(async (h) => {
    h.write(".pi/agents/worker.md", agent("name: worker\npermissionMode: default"));
    for (const call of selfEdits()) {
      const before = h.dialogs.length;
      h.choices.push("Allow now");
      assert.equal(await h.toolCall(...call), undefined, shown(call));
      assert.equal(h.dialogs.length, before + 1, "one prompt");
      await asks(h, call, "again");
      h.choices.push("Allow for this session");
      assert.equal((await h.toolCall(...call))?.block, true, "an answer that was not offered denies");
      assert.equal((await h.toolCall(...call))?.block, true, "closing the dialog denies");
    }
    assert.equal(existsSync(join(h.cwd, ".pi/permissions.json")), false, "nothing is saved");
  });
});

test("W3-104 an ask rule adds no second prompt and no session approval", async () => {
  await everywhere(async (h) => {
    await asks(h, write(".pi/permissions.json"));
    await asks(h, bash("cat .pi/permissions.json"));
  }, { userConfig: { permissions: { ask: ["Edit", "Bash(cat *)"] } } });
});

// ---------------------------------------------------------------- nobody to ask

const deniedWithReason = async (h: Harness, call: Call, hasUI: boolean) => {
  const verdict = await h.toolCall(call[0], call[1], hasUI);
  assert.equal(verdict?.block, true, shown(call));
  assert.match(verdict.reason, /permission file|agent file|mode of agent worker/, shown(call));
  assert.match(verdict.reason, /surface/i);
  assert.match(verdict.reason, /user/i);
  assert.doesNotMatch(verdict.reason, /allow rule|bypass mode|--permission-mode|"allow"/i);
  assert.equal(h.dialogs.length, 0);
};

test("W3-105 without a UI the call is denied with a reason", async () => {
  await everywhere(async (h) => {
    h.write(".pi/agents/worker.md", agent("name: worker\npermissionMode: default"));
    for (const call of selfEdits()) await deniedWithReason(h, call, false);
  }, { userConfig: { permissions: { allow: ["Edit", "Bash"] } } });
});

test("W3-105 in a subagent the call is denied with a reason, whatever its mode", async () => {
  for (const mode of MODES) {
    for (const cwdInHome of PROJECTS) {
      const env = { PI_SUBAGENT_EXTENSION_BINDINGS: JSON.stringify({ "pi-permissions/1": { mode } }) };
      await withHarness({ child: true, env, ...(cwdInHome ? { cwdInHome } : {}), userConfig: { permissions: { allow: ["Edit", "Bash"] } } }, async (h) => {
        h.write(".pi/agents/worker.md", agent("name: worker\npermissionMode: default"));
        await h.sessionStart();
        for (const call of selfEdits()) {
          await deniedWithReason(h, call, false);
          await deniedWithReason(h, call, true);
        }
        assert.equal(await h.toolCall(...edit(".pi/agents/worker.md", "Body.", "Text."), false), undefined);
        assert.equal(await h.toolCall("read", { path: ".pi/permissions.json" }, false), undefined);
      });
    }
  }
});

test("W3-105 deny rules and the floor block first, without a prompt", async () => {
  await everywhere(async (h) => {
    for (const call of [write(".pi/permissions.json"), bash("cat .pi/permissions.json")]) {
      assert.match((await h.toolCall(...call))?.reason, /^Denied by rule/);
    }
    assert.match((await h.toolCall(...bash("rm -rf / .pi/permissions.json")))?.reason, /safety floor/);
    assert.match((await h.toolCall(...bash(`${"$(".repeat(40)}true${")".repeat(40)}`)))?.reason, /too complex/);
    assert.equal(h.dialogs.length, 0);
  }, { userConfig: { permissions: { deny: ["Edit(.pi/**)", "Bash(cat *)"] } } });
  await everywhere(async (h) => {
    assert.match((await h.toolCall(...write("~/.pi/agent/permissions.json")))?.reason, /safety floor/);
    assert.equal(h.dialogs.length, 0);
  }, { userConfig: { protectedPaths: ["~/.pi"] } });
});

test("W3-105 an error in the check prompts instead of skipping it", () => {
  const input = { get content(): never { throw new Error("broken input"); } };
  const target = { spec: "Write(x)", family: "path", tool: "Write", piTool: "write", path: "/p/.pi/agents/x.md" } as const;
  const env = { agentName: undefined, cwd: "/p", home: "/h", agentDir: "/h/.pi/agent" };
  assert.match(selfEditReason(target, input, () => env) ?? "", /broken input/);
});

// ---------------------------------------------------------------- the user's own ways

test("W3-106 dialog saves still work", async () => {
  await withHarness({ flags: { "permission-mode": "default" } }, async (h) => {
    await h.sessionStart();
    for (const [choice, tool, file] of [
      ["Allow in project directory", "web_search", join(h.cwd, ".pi/permissions.json")],
      ["Allow in global directory", "some_tool", join(h.agentDir, "permissions.json")],
    ] as const) {
      h.choices.push(choice);
      assert.equal(await h.toolCall(tool, {}), undefined);
      assert.equal(JSON.parse(readFileSync(file, "utf-8")).permissions.allow.length, 1);
      const before = h.dialogs.length;
      assert.equal(await h.toolCall(tool, {}), undefined);
      assert.equal(h.dialogs.length, before, "saved");
    }
  });
});

test("W3-106 hand edits still apply from the next call", async () => {
  await withHarness({ flags: { "permission-mode": "bypassPermissions" }, projectConfig: {}, fakeWatch: true }, async (h) => {
    await h.sessionStart();
    assert.equal(await h.toolCall(...bash("echo hi")), undefined);
    h.write(".pi/permissions.json", JSON.stringify({ permissions: { deny: ["Bash(echo *)"] } }));
    h.fireWatchEvent(join(h.cwd, ".pi"), "permissions.json");
    assert.equal((await h.toolCall(...bash("echo hi")))?.block, true);
    assert.equal(h.dialogs.length, 0);
  });
});

// ---------------------------------------------------------------- docs

const repoFile = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf-8");

test("W3-107 the README names the limits and item9 is done", () => {
  const section = repoFile("README.md").split(/^## /m).find((part) => part.startsWith("Permission files are protected")) ?? "";
  for (const limit of [/scripts?/i, /MCP/, /`rm -r \.pi`/, /`create`/, /`update`/, /-delete/]) assert.match(section, limit);
  assert.match(section, /`Allow now`[\s\S]*`Deny`/);
  assert.match(section, /read tool/);
  const item = repoFile("docs/backlog/item9.md");
  assert.match(item, /\*\*Status:\*\* done/);
  assert.doesNotMatch(item, /- \[ \]/);
  assert.match(repoFile("docs/backlog/index.md"), /\[item9\].*\| done/);
});
