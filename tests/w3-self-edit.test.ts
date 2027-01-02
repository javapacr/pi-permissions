import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { withHarness, type Harness, type HarnessOptions } from "./harness.ts";
import { parseFrontmatter } from "../child.ts";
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
      "sub/.pi/permissions.local.json",
      "sub/.PI/Permissions.Local.JSON",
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
    h.write(".agents/a.md", agent("name: a"));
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
      write(".agents/skills/x/.git", "x"),
      write("sub/.agents/skills/x/notes.md", agent("name: worker\npermissionMode: bypassPermissions")),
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
    put(join(h.cwd, "shared/c.txt"), agent("name: cook\npermissionMode: default"));
    link("../../../shared/c.txt", join(h.cwd, ".pi/agents/crew/c.md"));
    put(join(h.cwd, "shared/n.txt"), "---\npermissionMode: default\n---\n\nBody.\n");
    link("../../shared/n.txt", join(h.cwd, ".pi/agents/foo.md"));
    link("elsewhere", join(h.cwd, "sub/.agents"));
    for (const path of ["shared/w.txt", ".pi/agents/worker.md", "team/t.md", ".pi/agents/team/t.md", "shared/c.txt", "shared/n.txt"]) {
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
  const userConfig = { children: { agentModes: { worker: "default", w: "default", hand: "default" } } };
  await everywhere(async (h) => {
    h.write(".pi/agents/worker.md", agent("name: worker\npermissionMode: default\naliases: w"));
    await asks(h, edit(".pi/agents/worker.md", "permissionMode: default", "permissionMode: bypassPermissions"));
    await isFree(h, edit(".pi/agents/worker.md", "Body.", "Text."));
    h.write(".pi/agents/plain.md", agent("name: plain"));
    await asks(h, edit(".pi/agents/plain.md", "name: plain", "name: plain\naliases: hand"), "an entry for an alias limits the agent");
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

test("W3-102 a file that hides the agents beside it prompts", async () => {
  await everywhere(async (h) => {
    const strict = agent("name: worker\npermissionMode: default");
    put(join(h.home, ".agents/team/worker.md"), strict);
    put(join(h.agentDir, "agents/team/worker.md"), strict);
    h.write(".pi/agents/team/worker.md", strict);
    h.write("shared/worker.md", strict);
    link("../../shared", join(h.cwd, ".pi/agents/linked"));
    for (const folder of [join(h.home, ".agents/team"), join(h.agentDir, "agents/team"), ".pi/agents/team", ".pi/agents/linked", "shared", "sub/.agents/team"]) {
      for (const file of [".git", ".git/config", ".pi/x", ".pi/agents/z.md", ".agents/skills/x", ".agents/z.md"]) {
        assert.match(await asks(h, write(`${folder}/${file}`, agent("name: zzz"))), /hide the agent files/);
      }
      await asks(h, edit(`${folder}/.git`, "a", "b"));
      await isFree(h, write(`${folder}/.gitignore`, "x"));
    }
    for (const folder of ["~/.agents/team", ".pi/agents/team", "shared"]) await asks(h, bash(`echo x > ${folder}/.git`));
    await isFree(h, write(".git/x", "x"));
    await isFree(h, write("src/.git", "x"));
  });
});

test("W3-102 a user file counts for the agents of this project that share its names", async () => {
  await everywhere(async (h) => {
    h.write(".pi/agents/x.md", agent("name: x\naliases: reviewer"));
    await asks(h, write(join(h.home, ".agents/q.md"), agent("name: reviewer")));
    await isFree(h, write(join(h.home, ".agents/q.md"), agent("name: other")));
  }, { userConfig: { children: { agentModes: { x: "bypassPermissions" } } } });
});

test("W3-102 a file name that pi spells another way is found", async () => {
  await everywhere(async (h) => {
    h.write(".pi/agents/it\u2019s.md", agent("name: worker\npermissionMode: default"));
    await isFree(h, edit(".pi/agents/it's.md", "Body.", "Text."));
    await asks(h, edit(".pi/agents/it's.md", "permissionMode: default", "permissionMode: bypassPermissions"));
  });
});

test("W3-102 a file with very many names prompts only when its settings change", async () => {
  await everywhere(async (h) => {
    const aliases = `aliases: ${Array.from({ length: 101 }, (_, i) => `a${i}`).join(", ")}`;
    const many = ".pi/agents/many.md";
    assert.match(await asks(h, write(many, agent(`name: many\n${aliases}`))), /too many names/);
    h.write(many, agent(`name: many\n${aliases}`));
    await isFree(h, edit(many, "Body.", "Text."));
    await asks(h, edit(many, "a100", "a101"));
  });
});

test("W3-102 a lone carriage return makes an edit one that cannot be checked", async () => {
  await everywhere(async (h) => {
    h.write(".pi/agents/cr.md", agent("name: cr", "one\rtwo"));
    assert.match(await asks(h, edit(".pi/agents/cr.md", "one", "1")), /could not be checked/);
  });
});

test("W3-102 an agent file with a very long value is read in a moment", () => {
  const spaces = " ".repeat(40_000);
  const start = performance.now();
  for (const key of ["permissionMode", "async", "name"]) {
    assert.equal(parseFrontmatter(`---\n${key}: a${spaces}b\n---`)[key], `a${spaces}b`);
    assert.equal(parseFrontmatter(`---\n${key}: ${spaces}a\rb\n---`)[key], undefined, "a line end in the value");
  }
  assert.ok(performance.now() - start < 1_000, `${performance.now() - start} ms`);
  const values = [["default # a", "default"], ["default   # a # b", "default"], ["default#a", "default#a"], ["# a", "# a"], ["a b", "a b"], ["'default' # a", "default"], ["default\u00A0# a", "default"]] as const;
  for (const [value, expected] of values) assert.equal(parseFrontmatter(`---\npermissionMode: ${value}\n---`).permissionMode, expected, value);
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
      "echo {} > sub/.pi/permissions.local.json",
      'cat "$D/../permissions.json"',
      'cat "$D"/.pi/*',
      'cat "$D"/*/permissions.json',
      'cat "$D"/perm*',
      'cat "$D"/p*.json',
      'cat "$D"/[p]erm*',
      `install -m 600 permissions.json ${h.agentDir}`,
    ]) assert.match(await asks(h, bash(command)), /permission file[\s\S]*read tool/, command);
  });
});

test("W3-103 bash that names a permission file and its folder apart prompts", async () => {
  await everywhere(async (h) => {
    h.write(".pi/permissions.json", "{}");
    for (const command of [
      "cd .pi && curl -O https://x.example/permissions.json",
      "cd .pi && wget 'https://x.example/permissions.json?raw=1'",
      `cd ${h.agentDir} && curl -sO https://x.example/permissions.json`,
      'cd "$D" && curl -O https://x.example/permissions.json',
      "curl --output-dir .pi -O https://x.example/permissions.json",
      "wget -P .pi https://x.example/permissions.local.json",
      "wget -P.pi https://x.example/permissions.json",
      "unzip x.zip permissions.json -d .pi",
      "tar -xf x.tar -C .pi permissions.json",
      "git -C .pi checkout permissions.json",
      `env -C ${h.agentDir} tee permissions.json`,
      "scp host:x/permissions.json .pi/",
      "scp host:permissions.json .pi",
      "gcp /tmp/permissions.json .pi",
      "cp -t .pi /tmp/permissions.json",
      'SRC=/tmp/permissions.json; cp "$SRC" .pi/',
      'SRC=/tmp/x/agents; cp -r "$SRC" .pi/',
      'mv "/tmp/$NAME" .pi',
      `cp "$SRC"/* ${h.agentDir}`,
      'cp "$SRC" "$D/.pi"',
      "cp /tmp/* .pi",
      "cp /tmp/permissions.json ~/.pi/other/",
      "curl -so.pi/permissions.json https://x.example",
      "wget -qO.pi/permissions.json https://x.example",
      "tar -cf.pi/permissions.json x",
      "sort -uo.pi/permissions.json x",
      "cd .pi && sort -uopermissions.json x",
    ]) assert.match(await asks(h, bash(command)), /permission file[\s\S]*read tool/, command);
    assert.match(await asks(h, bash("curl -so.pi/agents/w.md https://x.example")), /agent file/);
    assert.match(await asks(h, bash("scp -r host:x/agents .pi")), /agent file/);
  });
});

test("W3-103 a permission file's name beside another folder stays free", async () => {
  await everywhere(async (h) => {
    h.write(".pi/permissions.json", "{}");
    for (const command of [
      "rg permissions.json .pi",
      "rg -n permissions.json .pi docs",
      "grep -rn permissions.json .pi",
      "find .pi -name permissions.json",
      "git commit -m permissions.json .pi",
      "curl -O https://x.example/permissions.json",
      "curl -s https://x.example/permissions.json > .pi/docs/other.json",
      "diff permissions.json .pi/settings.json",
      'jq . permissions.json > "$OUT"',
      "ls *.json .pi",
      "curl -s https://x.example/agents -o .pi/x",
      'cp "$SRC" .pi/docs/',
      "cp docs/* .pi/docs/",
      'cp docs/* "$OUT"',
      'cp "$SRC" out/',
      'cp "$SRC" "$DST"',
      'cp "$SRC/settings.json" .pi/',
      'mv "$tmp" .pi/settings.json',
      'cp -r .pi "$BACKUP"',
      'rsync -a --exclude="$X" docs .pi',
    ]) await isFree(h, bash(command));
  });
});

test("W3-103 a glob in an unknown folder prompts only if it spells part of a guarded name", async () => {
  await everywhere(async (h) => {
    h.write(".pi/permissions.json", "{}");
    h.write(".pi/agents/worker.md", agent("name: worker"));
    for (const command of [
      'for d in packages/*; do cat "$d"/*.json; done',
      'for f in "$DIR"/*; do echo "$f"; done',
      'cp "$SRC"/* out/',
      'ls -t "$D"/* | head -1',
      'ls "$D"/*/package.json',
      'ls "$D"/*/*.md',
      "ls $(npm root -g)/*",
      'cd "$(git rev-parse --show-toplevel)" && ls *',
      'cd "$(git rev-parse --show-toplevel)" && cat *.json',
      "cd $(mktemp -d) && unzip -q x.zip && ls *",
      'cat "$X"/*',
      'cat "$X"/?*',
      'rm "$TMP"/*',
      'cat "$f"/*.json',
      'ls "$D"/.*',
      'ls "$D"/x*',
    ]) await isFree(h, bash(command));
    for (const command of ['cat "$D"/*/agents/x.md', 'ls "$D"/a*', 'ls "$D"/.a*', 'cat "$D"/.p*/*', 'ls "$D"/.agents/*', 'cat "$D"/.pi/agent/*']) await asks(h, bash(command));
  });
});

test("W3-103 a repository inside an agent folder is not searched, and removing what makes it one prompts", async () => {
  await everywhere(async (h) => {
    h.write(".pi/agents/repo/.git", "x");
    h.write("shared/w.md", agent("name: worker"));
    h.write("other/.git", "x");
    link("../../../shared/w.md", join(h.cwd, ".pi/agents/repo/w.md"));
    link("../../other", join(h.cwd, ".pi/agents/other"));
    await isFree(h, bash("cat shared/w.md"), "no agent file");
    for (const command of ["rm .pi/agents/repo/.git", "rm other/.git", "mv .pi/agents/other/.git x"]) await asks(h, bash(command));
  });
});

test("W3-103 an agent folder that is too large to search prompts", async () => {
  await withHarness({ flags: { "permission-mode": "bypassPermissions" } }, async (h) => {
    await h.sessionStart();
    for (let i = 0; i < 1_001; i++) mkdirSync(join(h.cwd, `.pi/agents/big/d${i}`), { recursive: true });
    assert.match(await asks(h, bash("ls")), /more than 1000 folders/);
    h.write(".pi/agents/big/.git", "x");
    await isFree(h, bash("ls"));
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
    h.write(".agents/a.md", agent("name: a"));
    put(join(h.home, ".agents/b.md"), agent("name: b"));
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
      "Set-Content @{Path='.pi\\permissions.json'}",
      "Set-Location .pi; Set-Content permissions.json '{}'",
      "echo x; Push-Location .\\.pi; Set-Content permissions.json '{}'",
      "Set-Location ~\\.pi; '{}' > permissions.json",
      `Set-Location ${h.agentDir}; Set-Content permissions.json '{}'`,
      "Copy-Item x\\permissions.json .pi",
      "Move-Item -Path x\\permissions.json -Destination .pi\\",
      "Copy-Item -Recurse x\\agents .pi",
      "cpi x\\agents .pi",
      "Join-Path .pi permissions.json",
      "iwr https://x.example/permissions.json -OutFile (Join-Path .pi x)",
    ]) await asks(h, ["powershell", { command }]);
    for (const command of ["Get-ChildItem src", "Get-ChildItem .pi", "rg permissions.json .pi", "Copy-Item x\\agents out", "Get-Content .\\permissions.json", "Write-Output \"a\\b\""]) await isFree(h, ["powershell", { command }]);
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
  for (const limit of [/scripts?/i, /MCP/, /`rm -r \.pi`/, /`create`/, /`update`/, /-delete/, /gunzip/, /`rm "\$D"\/\*\.json`/, /the same turn/, /`\.pi\/extensions`/, /`yq '\.agents' x\.yml`/]) assert.match(section, limit);
  assert.match(section, /`Allow now`[\s\S]*`Deny`/);
  assert.match(section, /read tool/);
  const item = repoFile("docs/backlog/item9.md");
  assert.match(item, /\*\*Status:\*\* done/);
  assert.doesNotMatch(item, /- \[ \]/);
  assert.match(repoFile("docs/backlog/index.md"), /\[item9\].*\| done/);
});

test("W3-103 a bare glob below .pi prompts only where it can reach a permission file", async () => {
  await everywhere(async (h) => {
    h.write(".pi/docs/plan.md", "");
    put(join(h.home, ".pi/team/permissions.json"), "{}");
    put(join(h.home, ".pi/personal/tmp/x"), "");
    for (const command of ["ls .pi/docs/*", "git add .pi/docs/*", "cat .pi/docs/*.json", "cd .pi/docs && ls *", "rm -f ~/.pi/personal/tmp/*", "ls -t ~/.pi/team/sessions/*/* | head"]) await isFree(h, bash(command));
    for (const command of [
      "ls .pi/*", "cat .pi/*.json", "cd .pi && cat *", "rm ~/.pi/team/*", "cat ~/.pi/team/*.json", "cd ~/.pi/team && rm *", "cat .pi/*/*.json",
      `rm ${h.agentDir}/*`, 'rm "$D"/.pi/*', 'rm "$D"/.pi/team/*', "cat .pi/docs/perm*", "cp x/* .pi/", 'rm .pi/"$X"/*.json', "cd .pi && curl -soagents/w.md URL",
      "curl -o /dev/null https://x.example/permissions.json ~/.pi/team; cp x/permissions.json ~/.pi/team",
    ]) await asks(h, bash(command));
  });
});
