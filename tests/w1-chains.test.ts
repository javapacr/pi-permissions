import assert from "node:assert/strict";
import { homedir } from "node:os";
import { test } from "node:test";
import { matchBashRule } from "../rules/bash.ts";
import { withHarness, type Harness } from "./harness.ts";

const bash = (command: string) => ({ command });
const BYPASS = { "permission-mode": "bypassPermissions" };
const NO_SEEDS = { useDefaults: { rules: false } };

const RM_COMMANDS = [
	"cd x && rm -rf y",
	"a; rm -rf y",
	"a | rm -rf y",
	"bash -c 'rm -rf y'",
	"env A=1 rm -rf y",
	"/bin/rm -rf y",
	"rm -fr y",
	"rm -r -f y",
	"rm --recursive --force y",
	"time -p rm -rf y",
	"command -p rm -rf y",
	"sudo /bin/rm -rf y",
	"sudo rm -fr y",
	"sudo env rm -rf y",
];

const MORE_RM_COMMANDS = [
	"rm y -rf",
	"rm -Rfv y",
	"rm -Rf y",
	"rm --rec --forc y",
	"RM -rf y",
	"\\rm -rf y",
	"'rm' -rf y",
	"\\sudo rm -rf y",
	"( rm -rf y )",
	"{ rm -rf y; }",
	"! rm -rf y",
	"echo $(rm -rf y)",
	"xargs rm -rf y",
	"nohup rm -rf y",
	"time rm -rf y",
	"/usr/bin/time -o f rm -rf y",
	"find . -name x -exec rm -rf {} \\;",
	"find . -execdir env rm -fr {} +",
	"find . -okdir rm -rf {} +",
	"bash <<EOF\ncd x && rm -rf y\nEOF",
	"/bin/rm -rf 'a\nb'",
	"cd x && sudo -p '' rm -rf y",
	"cd x && sudo -p 'a b' rm -rf y",
	"cd x && sudo FOO='a b' rm -rf y",
	"cd x && sudo -p '\\'' rm -rf y",
	"/usr/bin/sudo rm -rf y",
	"cd x && /usr/bin/sudo -u root rm -rf y",
	"find . -exec sudo rm -rf {} +",
	"find . -exec sudo -u root /bin/rm -fr {} \\;",
	"find . -ok rm -rf {} +",
	"sudo find . -exec rm -rf {} +",
	"/usr/bin/find . -exec rm -rf {} +",
	"ash -c 'rm -rf y'",
	"csh -c 'rm -rf y'",
	"A=1 time -o f rm -rf y",
	"sudo A=1 -u root rm -rf y",
	"cd x && sudo a-b=1 -E rm -rf y",
	"cd x && 'a b/rm' -rf y",
	"sudo 'a b/rm' -rf y",
	"doas rm -rf y",
	"nice -n 5 rm -rf y",
	"ionice -c 3 rm -rf y",
	"timeout 5 rm -rf y",
	"gtimeout 5 rm -rf y",
	"stdbuf -oL rm -rf y",
	"setsid rm -rf y",
	"exec rm -rf y",
	"caffeinate -i rm -rf y",
	"flock /l rm -rf y",
	"chroot /r rm -rf y",
	"/usr/bin/command rm -rf y",
	"/usr/bin/builtin rm -rf y",
	"watch rm -rf y",
	// False positives: known limits, in the README and #49.
	"timeout 60 rg 'rm -rf' docs",
	"git ls-files | xargs grep 'rm -rf'",
	"rg -t sh 'rm -rf' .",
];

const ORDINARY = [
	'git commit -m "stop using rm -rf in scripts"',
	'git commit -m "fix\ntime to rm -rf less"',
	'git commit -m "docs: say when gh pr merge runs"',
	'echo "rm -rf x"',
	'echo "gh pr merge 1"',
	'grep -rn "rm -rf" docs',
	"echo env rm -rf y",
	"ls rm -rf",
	"man env rm -rf",
	"find . -name rm -rf",
	"rm -r y",
	"rm -f y",
	"rm -- -rf",
	"cd x && rm -r y",
	"gh pr view 1",
	"find . -exec",
	"bash -c 'echo a/rm -rf x'",
	"bash -lc 'cd ~/work/gh pr merge && ls'",
	"sudo ls a=b rm -rf y",
	"sudo bash -c 'echo not rm -rf x'",
	"find . -exec echo sudo rm -rf {} +",
	"cd x && sudo -p rm -r y",
	`sudo bash -c "echo ${"a ".repeat(70)}"`,
];

async function assertPrompts(h: Harness, commands: string[]): Promise<void> {
	for (const command of commands) {
		const before = h.dialogs.length;
		h.choices.push("Allow now");
		assert.equal(await h.toolCall("bash", bash(command)), undefined, command);
		assert.equal(h.dialogs.length, before + 1, command);
	}
}

test("W1-101 an ask rule prompts for rm -rf inside chains, wrappers, paths and split flags", async () => {
	const userConfig = { ...NO_SEEDS, permissions: { ask: ["Bash(rm -rf *)"] } };
	await withHarness({ flags: BYPASS, userConfig }, async (h) => {
		await h.sessionStart();
		await assertPrompts(h, [...RM_COMMANDS, ...MORE_RM_COMMANDS]);
		const prompted = h.dialogs.length;
		for (const command of ORDINARY) assert.equal(await h.toolCall("bash", bash(command)), undefined, command);
		assert.equal(h.dialogs.length, prompted, "ordinary commands stay unprompted");
	});
});

test("W1-101 a gh pr merge ask rule does not prompt for ordinary mentions of it", () => {
	for (const command of ORDINARY) {
		assert.equal(matchBashRule("gh pr merge *", command, { normalize: true }), false, command);
	}
	for (const command of ["cd x && gh pr merge 1", "env /usr/bin/gh pr merge 1", "bash -c 'gh pr merge 1'"]) {
		assert.equal(matchBashRule("gh pr merge *", command, { normalize: true }), true, command);
	}
});

test("W1-101 rules match the words of a command, and its file name in either case", () => {
	const cases: Array<[string, string]> = [
		["Rscript *", "/usr/bin/Rscript a"],
		["Rscript *", "cd x && /usr/bin/Rscript a"],
		["gh pr merge *", "gh 2>/dev/null pr merge 1"],
		["rm -fr *", "cd x && rm -fr y"],
		["rm -rf -v y", "rm -rfv y"],
		["rm -rf -- y", "cd x && rm -fr -- y"],
		[`rm -rf ${homedir()}/x`, "cd x && rm -rf ~/x"],
	];
	for (const [pattern, command] of cases) {
		assert.equal(matchBashRule(pattern, command, { normalize: true }), true, `${pattern} <- ${command}`);
	}
	const script = `sudo bash -c "echo ${"a ".repeat(70)}"`;
	assert.equal(matchBashRule("gh pr merge *", script, { normalize: true }), false, script);
});

test("W1-101 command -v and -V only look names up, so the names are not commands", () => {
	const match = (pattern: string, command: string) => matchBashRule(pattern, command, { normalize: true });
	for (const command of [
		"command -v curl",
		"command -V curl",
		"command -pv curl",
		"command -p -v curl",
		"command 2>/dev/null -v curl",
		"time command -v curl",
		"command -v jq curl psql",
		"if ! command -v curl >/dev/null 2>&1; then echo 'install curl'; fi",
		"curl_path=$(command -v curl); echo $curl_path",
		`command -v ${"a ".repeat(70)}`,
	]) {
		assert.equal(match("curl *", command), false, command);
	}
	for (const command of [
		"command -v curl && curl x",
		"command -v jq || curl x",
		"command -v $(curl x)",
		'command -v "$(curl x)"',
		"command -v jq >$(curl x)",
		"command curl x",
		"command -p curl x",
		"command -- curl x",
		// These options are not `command`'s.
		"command time -v curl x",
		"command -p time -v curl x",
		"A=1 time -o command -v curl x",
		"A=1 time -v curl x",
		"command -- -v curl x",
		"command --verbose curl x",
		"builtin -v curl x",
		// Matched on main, and still are.
		"curl x; command -v jq",
		"command -v jq\ncurl x",
	]) {
		assert.equal(match("curl *", command), true, command);
	}
	assert.equal(match("command -v *", "command -v curl"), true);
});

const PREFIXED: Array<[string, string]> = [
	["gh pr merge *", "rtk gh pr merge 5"],
	["curl *", "rtk proxy curl https://x"],
	["curl *", "rtk bypass curl https://x"],
	["rm -rf *", "mise exec -- rm -rf y"],
	["rm -rf *", "mise x node@22 -- rm -rf y"],
	["rm -rf *", "mise x node@22 npm:a@1 -- rm -rf y"],
	["rm -rf *", "mise -C d exec -j 2 -- rm -rf y"],
	["rm -rf *", "mise x -c 'rm -rf y'"],
	// Prefixes stack, and go with chains, wrappers, paths and `rm` flags.
	["rm -rf *", "rtk mise exec -- rm -rf y"],
	["rm -rf *", "mise exec -- rtk proxy rm -rf y"],
	["rm -rf *", "cd x && rtk rm -fr y"],
	["rm -rf *", "A=1 rtk rm -rf y"],
	["rm -rf *", "sudo rtk rm -rf y"],
	["rm -rf *", "rtk sudo -u root rm -rf y"],
	["rm -rf *", "env rtk rm -rf y"],
	["rm -rf *", "rtk env A=1 rm -rf y"],
	["rm -rf *", "rtk bash -c 'cd x && rm -rf y'"],
	["rm -rf *", "rtk find . -exec rm -rf {} +"],
	["rm -rf *", "/opt/homebrew/bin/rtk /bin/rm -rf y"],
	["rm -rf *", "/opt/homebrew/bin/mise exec -- /bin/rm -rf y"],
	["rm -rf *", "rtk 2>/dev/null rm -rf y"],
	// rtk's own options, and its subcommands that run a command.
	["rm -rf *", "rtk -v --skip-env rm -rf y"],
	["rm -rf *", "rtk proxy --skip-env rm -rf y"],
	["rm -rf *", "rtk proxy -- rm -rf y"],
	["rm -rf *", "rtk run rm -rf y"],
	["rm -rf *", "rtk run -c 'rm -rf y'"],
	["rm -rf *", "rtk err rm -rf y"],
	["rm -rf *", "rtk summary rm -rf y"],
	["rm -rf *", "rtk test --shell sh 'rm -rf y'"],
	// Rules that spell more than one command, quotes, or the words before `rtk`.
	["curl * | sh", "rtk curl https://x | sh"],
	["curl * | sh", "rtk proxy curl https://x | sh"],
	["cd * && git push *", "cd x && rtk git push origin"],
	['git commit -m "wip*', 'rtk git commit -m "wip 1"'],
	["uv run pytest *", "uv run rtk pytest -x"],
	["uv run pytest *", "cd x && uv run rtk pytest -x"],
	["timeout 5 git push *", "timeout 5 rtk git push origin"],
	["A=1 git push *", "A=1 rtk git push origin"],
	["rtk test *", "rtk test rm -rf y"],
	["test *", "rtk test x"],
];

test("#51: ask and deny rules match behind rtk and mise exec, allow rules do not", async () => {
	for (const [pattern, command] of PREFIXED) {
		assert.equal(matchBashRule(pattern, command, { normalize: true }), true, `${pattern} <- ${command}`);
		if (!command.startsWith(pattern.slice(0, -1))) assert.equal(matchBashRule(pattern, command), false, `allow: ${pattern} <- ${command}`);
	}
	const permissions = { ask: ["Bash(gh pr merge *)"], deny: ["Bash(rm -rf *)", "Bash(curl *)"] };
	await withHarness({ flags: BYPASS, userConfig: { ...NO_SEEDS, permissions } }, async (h) => {
		await h.sessionStart();
		await assertPrompts(h, ["rtk gh pr merge 5", "cd x && rtk gh pr merge 5"]);
		for (const command of ["rtk proxy curl https://x", "mise exec -- rm -rf y"]) {
			assert.equal((await h.toolCall("bash", bash(command)))?.block, true, command);
		}
	});
});

test("#51: words that rtk and mise only pass on are not commands", () => {
	const ordinary: Array<[string, string]> = [
		["curl *", "rtk grep -rn curl src"],
		["curl *", "rtk proxy rg curl src"],
		["curl *", "rtk git log --grep curl x"],
		["curl *", "echo rtk curl x"],
		["curl *", "rtk"],
		["curl *", "rtk -v"],
		["curl *", "rtk proxy"],
		["rm -rf *", 'rtk git commit -m "stop using rm -rf"'],
		["rm -rf *", "rtk rg 'rm -rf' docs"],
		["rm -rf *", "mise exec -- rg 'rm -rf' docs"],
		["rm -rf *", "mise run clean -- rm -rf y"],
		["curl *", "mise use curl"],
		["curl *", "mise exec curl@8"],
		["curl *", "mise exec -- echo curl x"],
		["gh pr merge *", `rtk git add ${"a ".repeat(500)}`],
		["gh pr merge *", `mise exec -- eslint ${"a ".repeat(500)}`],
	];
	for (const [pattern, command] of ordinary) {
		assert.equal(matchBashRule(pattern, command, { normalize: true }), false, `${pattern} <- ${command}`);
	}
	// RTK runs the same command under another name: a known limit.
	assert.equal(matchBashRule("cat *", "rtk read f", { normalize: true }), false);
});

test("#51: long runs of rtk and mise prefixes stay fast and match once too complex", () => {
	const start = performance.now();
	for (const prefix of ["rtk ", "rtk proxy ", "mise x -- ", "rtk mise x -- "]) {
		assert.equal(matchBashRule("rm -rf *", `${prefix.repeat(20)}ls`, { normalize: true }), false, prefix);
		assert.equal(matchBashRule("rm -rf *", `${prefix.repeat(20)}rm -rf y`, { normalize: true }), true, prefix);
		assert.equal(matchBashRule("rm -rf *", `${prefix.repeat(5_000)}ls`, { normalize: true }), true, prefix);
	}
	const took = performance.now() - start;
	assert.ok(took < 3000, `${took.toFixed(0)}ms`);
});

test("W1-102 a rule written with ~ is enough on its own to block", async () => {
	const userConfig = { ...NO_SEEDS, permissions: { deny: ["Bash(rm -rf ~/x)"] } };
	await withHarness({ flags: BYPASS, userConfig }, async (h) => {
		await h.sessionStart();
		const verdict = await h.toolCall("bash", bash("cd x && rm -rf ~/x"));
		assert.equal(verdict?.block, true);
		assert.ok(verdict.reason.includes("Bash(rm -rf ~/x)"), verdict.reason);
	});
});

test("W1-102 a deny rule blocks the same commands and the reason names the rule", async () => {
	const deny = ["Bash(rm -rf *)", "Bash(./deploy.sh *)", "Bash(Rscript *)", "Bash(rm -rf ~/x)"];
	const cases: Array<[string, string]> = [
		...[...RM_COMMANDS, ...MORE_RM_COMMANDS].map((command): [string, string] => [command, "Bash(rm -rf *)"]),
		["cd x && ./deploy.sh prod", "Bash(./deploy.sh *)"],
		["cd x && Rscript run.R", "Bash(Rscript *)"],
	];
	await withHarness({ flags: BYPASS, userConfig: { ...NO_SEEDS, permissions: { deny } } }, async (h) => {
		await h.sessionStart();
		for (const [command, rule] of cases) {
			const verdict = await h.toolCall("bash", bash(command));
			assert.equal(verdict?.block, true, command);
			assert.ok(verdict.reason.includes(rule), `${command}: ${verdict.reason}`);
		}
		assert.equal(h.dialogs.length, 0);
	});
	for (const command of ["cd x && rm -rf ~/x", "cd x && rm -fr ~/x", 'cd x && rm -rf "$HOME"/x']) {
		assert.equal(matchBashRule("rm -rf ~/x", command, { normalize: true }), true, command);
	}
});

test("W1-103 a command too complex to read matches every ask and deny rule", async () => {
	const tooComplex = [
		`echo ${"$(".repeat(40)}ls${")".repeat(40)}`,
		`env ${"a ".repeat(65)}`,
		`command ls ${"a ".repeat(65)}`,
		`find . ${"-exec a ".repeat(65)}`,
		`cd x && ${"sudo -h ".repeat(100)}ls`,
		`sudo env ${"a ".repeat(65)}`,
		`env ${"a ".repeat(60)}${"x".repeat(100_000)}`, // forms past the size cap
		`find . ${"-exec a ".repeat(64)}${"'' ".repeat(300_000)}`, // empty words count too
	];
	for (const command of tooComplex) {
		assert.equal(matchBashRule("gh pr merge *", command, { normalize: true }), true, command);
		assert.equal(matchBashRule("gh pr merge *", command), false, command);
	}
	for (const command of [
		`env ${"a ".repeat(64)}`,
		`command ${"a ".repeat(64)}`,
		`sudo env ${"a ".repeat(64)}`,
		`find . ${"-exec a ".repeat(64)}`,
		`${"env ".repeat(60)}ls`,
	]) {
		assert.equal(matchBashRule("gh pr merge *", command, { normalize: true }), false, `within the bound: ${command}`);
	}
	assert.equal(matchBashRule("gh pr merge *", `env ${"a ".repeat(60)}${"x".repeat(10_000)}`, { normalize: true }), false, "under the size cap");
	assert.equal(matchBashRule("gh pr merge *", `ls ${"a ".repeat(500)}`, { normalize: true }), false, "no wrapper");

	for (const [action, isBlocked] of [["ask", false], ["deny", true]] as const) {
		// The safety floor blocks what it cannot read before any rule is asked.
		const userConfig = { useDefaults: false, permissions: { [action]: ["Bash(gh pr merge *)"] } };
		await withHarness({ flags: BYPASS, userConfig }, async (h) => {
			await h.sessionStart();
			h.choices.push("Allow now");
			const verdict = await h.toolCall("bash", bash(tooComplex[0]!));
			assert.equal(verdict?.block === true, isBlocked, action);
			assert.equal(h.dialogs.length, isBlocked ? 0 : 1, action);
			if (isBlocked) assert.ok(verdict!.reason.includes("Bash(gh pr merge *)"), verdict!.reason);
		});
	}
});

const CAUGHT_BEFORE: Array<[string, string[]]> = [
	["rm -rf *", [
		"rm -rf build",
		"rm -rf build\ntrue",
		"true\nrm -rf build",
		"true\r\nrm -rf build",
		"rm \\\n  -rf build",
		"rm -r\\\nf build",
		"r\\\nm -rf build",
		"su\\\ndo rm -rf build",
		"true\rrm -rf build",
		"rm  -rf build",
		"rm\t-rf build",
		"  rm   -rf   build  ",
		"sudo rm -rf build",
		"sudo -E rm -rf build",
		"sudo -u root rm -rf build",
		"sudo -uroot rm -rf build",
		"sudo --user=root rm -rf build",
		"sudo --user root -E rm -rf build",
		"sudo -- rm -rf build",
		"sudo -h rm -rf build",
		"sudo -h host rm -rf build",
		"sudo -p: rm -rf build",
		"sudo -u#0 rm -rf build",
		"sudo -D/tmp rm -rf build",
		'sudo -p "Password: " rm -rf build',
		"sudo -Eu root rm -rf build",
		"SUDO rm -rf build",
		'sudo -p "a\nb" rm -rf build',
		"FOO=1 rm -rf build",
		"FOO=1 BAR='a b' rm -rf build",
		'FOO="x y"  rm -rf build',
		"FOO=1 sudo -u root BAR=2 rm -rf build",
		"FOO=a\\ b rm -rf build",
		"FOO=$(echo a b) rm -rf build",
		"FOO=`echo a b` rm -rf build",
		"FOO+=1 rm -rf build",
		'FOO="a\nb" rm -rf build',
		'FOO=$(echo ")") rm -rf build',
		'FOO="$(echo "a b")" rm -rf build',
		'FOO="`echo "a b"`" rm -rf build',
		"FOO=${X:-a b} rm -rf build",
		"FOO=$'a\\' b' rm -rf build",
		"FOO=(a b) rm -rf build",
		"FOO=$(date) sudo -u root rm -rf build",
		"FOO=$[1 + 2] rm -rf build",
		"FOO=<(echo a b) rm -rf build",
		"FOO=a>(cat -n) rm -rf build",
		"sudo -p $'\\'' rm -rf build",
		'sudo -p ${P:-"}"} rm -rf build',
		'sudo -u "$(echo "root" | tr -d " ")" rm -rf build',
		"sudo --us root rm -rf build",
		"sudo --ch /tmp rm -rf build",
		"sudo FOO=1 rm -rf build",
		// The assignment leads past `-E`, the first word after which a command may start.
		'sudo -h -u -E a.b="$(ssh h rm -rf y)" -p"$(x)" ls',
		"sudo -h -u -E a.b='$(z rm -rf y)' -p'$(x)' ls",
		"cat <<EOF\nrm -rf build\nEOF",
		'git commit -m "note\nrm -rf build"',
		"rm -rf build && echo done",
		"rm -rf build; ls",
		"rm -rf build | cat",
		"rm -rf $DIR",
		'rm -rf "a b"',
	]],
	["gh pr merge", ["gh pr merge", "gh  pr merge", "GH_TOKEN=x gh pr merge", "sudo gh pr merge", "echo hi\ngh pr merge"]],
	["gh pr merge *", ["gh pr merge 1", "sudo gh pr merge 1"]],
	["gh release *", ["GH_TOKEN=x gh  release create v1"]],
	["git push *", ["git push\norigin main", "git push\ntrue", "true\ngit push origin main", "git push origin main\ntrue"]],
	["ls  *", ["ls \nfoo"]],
	["npm publish", ["npm  publish", "NPM_TOKEN=x npm publish"]],
	["sudo *", ["sudo  -u root  ls"]],
	["FOO=1 make *", ["FOO=1  make build"]],
	["*&& rm *", ["cd x && rm y"]],
	["echo 'a*", ["echo 'a b'"]],
	['git commit -m "*', ['git commit -m "x y"']],
];

test("W1-104 every command a rule caught before is still caught", () => {
	for (const [pattern, commands] of CAUGHT_BEFORE) {
		for (const command of commands) {
			assert.equal(matchBashRule(pattern, command, { normalize: true }), true, `${pattern} ${JSON.stringify(command)}`);
		}
	}
});

test("W1-105 allow rules match no more than before", async () => {
	const commands = ["/bin/mkdir x", "env mkdir x", "bash -c 'mkdir x'", "cd y && mkdir x", "MKDIR x", "\\mkdir x"];
	for (const command of commands) assert.equal(matchBashRule("mkdir *", command), false, command);
	const userConfig = { ...NO_SEEDS, permissions: { allow: ["Bash(mkdir *)"] } };
	await withHarness({ flags: { "permission-mode": "default" }, userConfig }, async (h) => {
		await h.sessionStart();
		assert.equal(await h.toolCall("bash", bash("mkdir x")), undefined);
		assert.equal(h.dialogs.length, 0, "the plain command stays allowed");
		await assertPrompts(h, commands);
	});
});

const QUOTED_WRAPPED = (size: number) => `env ${"a ".repeat(58)}'${"rm ".repeat(size / 3)}'`;

test("W1-103 long wrapped commands stay fast for many-star and case-insensitive rules", () => {
	const start = performance.now();
	const expectMatch = (pattern: string, command: string, expected: boolean, caseInsensitive = false) => {
		assert.equal(matchBashRule(pattern, command, { normalize: true, caseInsensitive }), expected, pattern);
		const took = performance.now() - start;
		assert.ok(took < 3000, `${pattern}: ${took.toFixed(0)}ms`);
	};
	for (const pattern of ["*rm*-rf*", "*r*m*-*r*f*", "*rm*-rf *", "*rm*\t-rf*"]) {
		expectMatch(pattern, QUOTED_WRAPPED(10_000), false);
		expectMatch(pattern, `${QUOTED_WRAPPED(10_000)} && rm x -rf y`, true);
		// Past the size cap, so it matches: too complex to check.
		expectMatch(pattern, QUOTED_WRAPPED(100_000), true);
		expectMatch(pattern, `env ls && echo '${"rm ".repeat(33_000)}'`, false);
	}
	// Many PowerShell rules share one folded copy of the forms.
	for (let i = 0; i < 100; i++) expectMatch(`Cmd${i} sub *`, QUOTED_WRAPPED(30_000), false, true);
});

test("W1-103 a case-insensitive rule does not fold the raw command again", () => {
	const command = `Set-Content f.txt '${"é ".repeat(5_000)}'`;
	const match = (i: number) => matchBashRule(`Cmd${i} *`, command, { normalize: true, caseInsensitive: true });
	const { toUpperCase } = String.prototype;
	let folds = 0;
	String.prototype.toUpperCase = function () {
		folds++;
		return toUpperCase.call(this);
	};
	try {
		assert.equal(match(0), false);
		assert.ok(folds >= 5_000, `the first rule folds the command: ${folds}`);
		folds = 0;
		for (let i = 1; i <= 10; i++) assert.equal(match(i), false);
	} finally {
		String.prototype.toUpperCase = toUpperCase;
	}
	assert.ok(folds < 100, `later rules fold only themselves: ${folds}`);
	// The copy belongs to one command.
	assert.equal(matchBashRule("cmd1 *", "CMD1 x", { normalize: true, caseInsensitive: true }), true);
	assert.equal(match(1), false);
});

test("W1-104 ask and deny globs need every part, in order and without overlap", () => {
	const cases: Array<[string, string, boolean]> = [
		["*rm*rm*", "rm", false],
		["*rm*rm*", "rm rm", true],
		["*ab*b", "ab", false],
		["ab*ba", "aba", false],
		["a*b*c", "a c b", false],
		["a*b", "a\u2028b", false],
		["ls:*", "lsof", false],
	];
	for (const [pattern, command, expected] of cases) {
		assert.equal(matchBashRule(pattern, command), expected, `allow: ${pattern} <- ${command}`);
		if (command.includes("\u2028")) continue; // the normalised forms read it as a space
		assert.equal(matchBashRule(pattern, command, { normalize: true }), expected, `${pattern} <- ${command}`);
	}
	// U+017F and U+212A uppercase to ASCII, which the regex `i` flag does not do.
	assert.equal(matchBashRule("s*", "\u017f x", { normalize: true, caseInsensitive: true }), false);
	assert.equal(matchBashRule("remove-item *", "REMOVE-Item x", { normalize: true, caseInsensitive: true }), true);
});

test("W1-104 ask and deny rules match everything the allow regex matches", () => {
	const pieces = ["rm", "RM", "-rf", "*", " *", ":*", " ", "\t", "\n", "\r", "a", "aa", "A", ".", "\\", "$", "(", "é", "É", "ß", "ſ", "K", "ı", "\u2028", "😀"];
	let seed = 11;
	const pick = (max: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % max;
	const build = (max: number) => Array.from({ length: pick(max) }, () => pieces[(pick(1 << 20) >> 5) % pieces.length]).join("");
	let hits = 0;
	for (let i = 0; i < 40_000; i++) {
		const pattern = build(6);
		const text = i % 2 ? build(7) : pattern.replaceAll("*", () => build(3));
		for (const caseInsensitive of [false, true]) {
			if (!matchBashRule(pattern, text, { caseInsensitive })) continue;
			hits++;
			assert.equal(matchBashRule(pattern, text, { caseInsensitive, normalize: true }), true, JSON.stringify([pattern, text]));
		}
	}
	assert.ok(hits > 5_000, `${hits} matches compared`);
});
