// Run against the trusted fork's extracted extension/out/extension.js.
const fs = require("node:fs");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const js = fs.readFileSync(process.argv[2], "utf8");

function section(start, end, from = 0) {
  const i = js.indexOf(start, from);
  const j = js.indexOf(end, i);
  assert(i >= 0 && j > i, start + " .. " + end);
  return js.slice(i, j);
}

// Use the bundled parser and policy. Supply only the esbuild module wrappers.
const policy = {
  init_importMetaUrl() {},
  __commonJS: (factory) => () => {
    const mod = { exports: {} };
    Object.values(factory)[0](mod.exports, mod);
    return mod.exports;
  },
};
vm.runInNewContext(
  section("// ../../packages/terminal-security/node_modules/shell-quote/quote.js",
    "var init_evaluateTerminalCommandSecurity") +
    "\nimport_shell_quote = require_shell_quote();", policy,
);
const evaluate = policy.evaluateTerminalCommandSecurity;
const ask = "allowedWithPermission";
const auto = "allowedWithoutPermission";
assert.equal(evaluate("disabled", "pwd"), "disabled");
assert.equal(evaluate(ask, "pwd"), ask);
assert.equal(evaluate(auto, "pwd"), auto);
assert.notEqual(evaluate(auto, "sudo example"), auto);
assert.notEqual(evaluate(auto, "unknown-command"), auto);
console.log("Passed bundled command policy checks");

let calls = 0, enabled = true, kind = 2, code = 0;
const folder = { uri: { scheme: "file", fsPath: "/home/test/project" } };
const vs = {
  workspace: {
    workspaceFolders: [folder], isTrusted: true,
    getConfiguration: () => ({ get: (name) => {
      assert.equal(name, "enableSshCommandCapture");
      return enabled;
    }}),
  },
  env: { remoteName: "ssh-remote" },
  ExtensionKind: { Workspace: 2 },
  window: { showWarningMessage: () => assert.fail("Unexpected popup") },
};
const cp = {
  spawn(shell, argv, opts) {
    calls++;
    assert.equal(opts.cwd, folder.uri.fsPath);
    assert.equal(shell, "/bin/bash");
    assert.equal(argv.join(" "), "-l -c pwd");
    const proc = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(), stderr: new EventEmitter(),
    });
    setImmediate(() => {
      proc.stdout.emit("data", Buffer.from("stdout-line\n"));
      proc.stderr.emit("data", Buffer.from("stderr-line\n"));
      proc.emit("close", code, code === null ? "SIGTERM" : null);
    });
    return proc;
  },
};
const scope = {
  vscode35: vs, process: { env: {}, platform: "linux" },
  import_node_child_process3: { default: cp },
  processTerminalForegroundStates: new Map(),
  processTerminalBackgroundStates: new Map(),
  setTimeout, clearTimeout, URL,
};
vm.runInNewContext([
  section("function isProcessBackgrounded(toolCallId)", "var processTerminalBackgroundStates,"),
  section("function getDecodedOutput(data4)", "var import_iconv_lite, import_node_child_process3"),
  section("function getStringArg(args2,", "function getOptionalStringArg("),
  section("function getBooleanArg(args2,", "var init_parseArgs"),
  section("    DEFAULT_TOOL_TIMEOUT_MS = 12e4;", "\n  }\n});", js.indexOf("var init_runTerminalCommand2")),
].join("\n"), scope);
const host = vm.runInNewContext("({" + section("      getSshTerminalCwd() {", "      getIdeInfo() {") + "})", scope);
// Exercise the exact renderer used to send terminal results to the model.
const path = require("node:path");
const gui = fs.readFileSync(path.resolve(path.dirname(process.argv[2]), "../gui/assets/index.js"), "utf8");
assert.match(gui, /\.RunTerminalCommand\?N=pft\(\$\)/);
const start = gui.indexOf("function pft(e){");
const end = gui.indexOf("function QB(", start);
assert(start >= 0 && end > start);
const render = vm.runInNewContext("(" + gui.slice(start, end) + ")");
const partial = [];
const extras = {
  toolCallId: "ssh-test",
  ide: {
    getIdeInfo: async () => ({ remoteName: "ssh-remote" }),
    getSshTerminalCwd: () => host.getSshTerminalCwd.call({ context: { extension: { extensionKind: kind } } }),
    runCommand: () => assert.fail("Unexpected interactive fallback"),
  },
  onPartialOutput: (item) => partial.push(item.contextItems[0].content),
};

async function test() {
  const dispatch = (opts = {}) => scope.runTerminalCommandImpl({ command: "pwd", ...opts }, extras);
  enabled = false;
  await assert.rejects(dispatch(), /enableSshCommandCapture/);
  enabled = true;
  kind = 1;
  await assert.rejects(dispatch(), /trusted Linux/);
  kind = 2;
  scope.process.platform = "win32";
  await assert.rejects(dispatch(), /trusted Linux/);
  scope.process.platform = "linux";
  vs.workspace.isTrusted = false;
  await assert.rejects(dispatch(), /trusted Linux/);
  vs.workspace.isTrusted = true;
  for (const folders of [[], [folder, folder], [{ uri: { scheme: "git", fsPath: "/tmp" } }]]) {
    vs.workspace.workspaceFolders = folders;
    await assert.rejects(dispatch(), /exactly one/);
  }
  vs.workspace.workspaceFolders = [folder];
  await assert.rejects(dispatch({ waitForCompletion: false }), /foreground/);
  assert.equal(calls, 0);
  const [out] = await dispatch();
  assert.equal(out.content, "stdout-line\nstderr-line\n");
  assert.equal(partial.at(-1), out.content);
  assert.equal(out.status, "Command completed");
  assert.equal(scope.processTerminalForegroundStates.size, 0);
  assert.match(render([out]), /stdout-line\nstderr-line\n\s*\[Status: Command completed\]/);
  delete extras.onPartialOutput;
  code = 7;
  const [err] = await dispatch();
  assert.match(err.status, /exit code 7/);
  assert.equal(err.content, out.content);
  assert.match(render([err]), /stderr-line[\s\S]*exit code 7/);
  console.log("Passed packaged GUI terminal result formatting");
  code = null;
  assert.match((await dispatch())[0].status, /SIGTERM/);
  assert.equal(calls, 3);
  assert.equal(scope.processTerminalForegroundStates.size, 0);
  console.log("Passed host checks, streaming, no callback, exit 7 and signal");

  const edit = section("async function* recursiveStream(llm,", "function shouldInjectApplyToken(");
  const e = { renderChatMessage: x => x.content, countTokens: x => x.length, INFINITE_STREAM_SAFETY: 0.9 };
  vm.runInNewContext(edit, e);
  const fake = {
    completionOptions: { maxTokens: 20 },
    async *streamChat() {
      yield { role: "thinking", content: "x".repeat(80) };
      yield { role: "assistant", content: "return 1" };
    },
  };
  async function collect() {
    let output = "";
    for await (const chunk of e.recursiveStream(fake, {}, "edit", [{ role: "user", content: "test" }])) {
      output += chunk.content;
    }
    return output;
  }
  assert.equal(await collect(), "return 1");
  fake.completionOptions.maxTokens = 8;
  await assert.rejects(collect(), /Token limit reached/);
  console.log("Passed inline edit filter and output limit");

  if (process.argv[3]) {
    // Bridge the simulated VS Code workspace to a real local Bash process.
    const real = require("node:child_process");
    if (process.platform === "linux") folder.uri.fsPath = process.cwd();
    cp.spawn = (_, args, opts) => {
      assert.equal(opts.cwd, folder.uri.fsPath);
      return real.spawn(process.argv[3], args, { cwd: process.platform === "linux" ? opts.cwd : process.cwd(), env: process.env });
    };
    const [result] = await dispatch({ command: "echo real-stdout; echo real-stderr >&2; exit 7" });
    assert.match(result.content, /real-stdout/);
    assert.match(result.content, /real-stderr/);
    assert.match(result.status, /exit code 7/);
    console.log("Passed real Bash subprocess check");
  }
}
test().catch(err => { console.error(err); process.exitCode = 1; });
