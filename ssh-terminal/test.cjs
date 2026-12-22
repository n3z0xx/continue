// Run against the trusted fork's extracted extension/out/extension.js.
const fs = require("node:fs");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { PassThrough } = require("node:stream");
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
      stdout: new PassThrough(), stderr: new PassThrough(),
    });
    setImmediate(() => {
      proc.stdout.write("stdout-line\n");
      proc.stderr.write("stderr-line\n");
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
  section("function markProcessAsBackgrounded(toolCallId)", "var processTerminalBackgroundStates,"),
  section("function runSshCommand(command, cwd, extras)", "var import_iconv_lite, import_node_child_process3"),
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

  // Exercise the shipped OpenAI conversion and streaming adapter. Only the
  // network response is scripted. Run the same payload with and without rules.
  const e = { countTokens: x => x.length, INFINITE_STREAM_SAFETY: 0.9 };
  vm.runInNewContext([
    section("function stripImages(messageContent)", "var init_messageContent"),
    section("function fromChatCompletionChunk(", "function handleTextDeltaEvent("),
    section("async function* recursiveStream(llm,", "function appendTokenToLastMessage("),
  ].join("\n"), e);
  const model = vm.runInNewContext("({" +
    section("supportsCompletions() {", "supportsPrefill() {") + "," +
    section("async *openAIAdapterStream(", "async *openAIAdapterNonStream(") +
    "})", e);
  let requests = 0;
  Object.assign(model, {
    providerName: "openai",
    _llmOptions: { useLegacyCompletionsEndpoint: false },
    completionOptions: { maxTokens: 20 },
    openaiAdapter: {
      async *chatCompletionStream(body) {
        requests++;
        assert.equal(body.messages.at(-1).content, "edit");
        assert.equal(body.messages.at(-1).role, "user");
        assert.equal(body.stream, true);
        for (const delta of [{ reasoning_content: "SENTINEL".repeat(12) },
          { reasoning: "another thought" }, { content: "value = 2\n" }]) {
          yield { choices: [{ delta }] };
        }
      },
    },
    streamChat(messages, signal) {
      return this.openAIAdapterStream({ messages }, signal, () => {});
    },
    async *streamComplete() { yield "plain completion"; },
  });
  async function collect(prompt, mode = "edit") {
    let output = "";
    for await (const chunk of e.recursiveStream(model, {}, mode, prompt)) {
      output += typeof chunk === "string" ? chunk : chunk.content;
    }
    return output;
  }
  const ruled = [{ role: "system", content: "a rule" }, { role: "user", content: "edit" }];
  for (const prompt of ["edit", ruled]) {
    model.completionOptions.maxTokens = 20;
    assert.equal(await collect(prompt), "value = 2\n");
    model.completionOptions.maxTokens = 8;
    await assert.rejects(collect(prompt), /Token limit reached/);
  }
  assert.equal(requests, 4);
  model.completionOptions.maxTokens = 32;
  assert.equal(await collect("edit", "apply"), "plain completion");
  model._llmOptions.useLegacyCompletionsEndpoint = true;
  assert.equal(await collect("edit"), "plain completion");
  console.log("Passed OpenAI edit deltas, both prompt forms, output limits and legacy routing");

  const tool = { function: { parameters: { properties: {
    waitForCompletion: { type: "boolean" }, command: { type: "string" },
  }}}, evaluateToolCallPolicy: evaluate };
  const sshTool = scope.sshForegroundTool(tool);
  assert.equal(sshTool.evaluateToolCallPolicy, evaluate);
  assert.equal(sshTool.function.parameters.properties.waitForCompletion.enum.join(), "true");
  assert.equal(tool.function.parameters.properties.waitForCompletion.enum, undefined);
  assert.equal(js.split("tools: getBaseToolDefinitions(ideInfo.remoteName)").length, 3);
  assert(gui.includes("!window.continueSshForegroundOnly&&"));
  assert(gui.includes("if(window.continueSshForegroundOnly)return;"));
  assert(js.includes('window.continueSshForegroundOnly = ${vscode16.env.remoteName === "ssh-remote"}'));
  console.log("Passed SSH tool schema and background control checks");

  let child;
  cp.spawn = (_, args, options) => {
    assert.equal(options.detached, true);
    assert.equal(options.stdio[0], "ignore");
    child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), pid: 43210,
    });
    return child;
  };
  async function begin() {
    child = null;
    const result = dispatch();
    await new Promise(resolve => setImmediate(resolve));
    assert(child);
    return { result };
  }
  const unicode = await begin();
  const a = Buffer.from("€Ж🙂"), b = Buffer.from("字Я");
  for (let i = 0; i < a.length; i++) {
    child.stdout.write(a.subarray(i, i + 1));
    if (i < b.length) child.stderr.write(b.subarray(i, i + 1));
  }
  child.stdout.end();
  child.stderr.end();
  child.emit("close", 0, null);
  assert.equal((await unicode.result)[0].content, "€字ЖЯ🙂");
  const live = [];
  extras.onPartialOutput = item => live.push(item.contextItems[0].content);
  const logs = await begin();
  child.stdout.write("START");
  for (let i = 0; i < 1024; i++) child.stdout.write("abcdefgh".repeat(1024));
  child.stderr.write("END");
  child.emit("close", 0, null);
  const [big] = await logs.result;
  assert.match(big.content, /^START[\s\S]*\[Output truncated[\s\S]*END$/);
  assert.equal(live.at(-1), big.content);
  assert(live.length < 50 && live.every(text => text.length < 16500));
  delete extras.onPartialOutput;
  console.log("Passed byte-split UTF-8 on two streams and bounded 8 MiB burst");

  // Test grace timers without sending a real signal to a host process.
  const timers = new Map();
  scope.setTimeout = (fn, delay) => { timers.set(fn, delay); return fn; };
  scope.clearTimeout = id => timers.delete(id);
  function fire(ms) {
    const fn = [...timers.keys()].find(f => timers.get(f) === ms);
    assert(fn, "missing timer " + ms);
    timers.delete(fn);
    fn();
  }
  const id = extras.toolCallId;
  const running = scope.processTerminalForegroundStates;
  for (const mode of ["normal", "ignores", "descendant", "timeout"]) {
    const signals = [];
    let alive = true;
    scope.process.kill = (pid, signal) => {
      assert.equal(pid, -43210);
      if (!alive) throw Object.assign(new Error("gone"), { code: "ESRCH" });
      if (signal) signals.push(signal);
      return true;
    };
    const pending = await begin();
    scope.markProcessAsBackgrounded(id);
    assert.equal(scope.isProcessBackgrounded(id), false);
    if (mode === "timeout") fire(120000);
    else await scope.killTerminalProcess(id);
    await scope.killTerminalProcess(id);
    assert(running.has(id));
    assert.deepEqual(signals, ["SIGTERM"]);
    if (mode === "normal") alive = false;
    if (mode === "descendant" || mode === "normal") child.emit("close", null, "SIGTERM");
    if (mode !== "normal") {
      assert(running.has(id));
      fire(5000);
      assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
      if (mode !== "descendant") child.emit("close", null, "SIGKILL");
    }
    const [stopped] = await pending.result;
    assert.match(stopped.status, mode === "timeout" ? /timed out/ : /cancelled/);
    assert.equal(running.size, 0);
    assert.equal(timers.size, 0);
  }
  const failed = await begin();
  child.emit("error", new Error("spawn failed"));
  await assert.rejects(failed.result, /spawn failed/);
  assert.equal(timers.size + running.size, 0);
  Object.assign(scope, { setTimeout, clearTimeout });
  console.log("Passed group cancellation, repeated Stop, timeout, descendants and tracking");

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
    if (process.platform === "linux") {
      // Only exercise process-group signals on Linux, using new sessions and
      // bounded children. The process IDs come directly from this invocation.
      scope.process = { env: { ...process.env, SHELL: process.argv[3] },
        platform: "linux", kill: process.kill.bind(process) };
      let launched;
      cp.spawn = (shell, args, opts) => (launched = real.spawn(shell, args, opts));
      const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
      function alive(pid) {
        try {
          const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
          return !["Z", "X"].includes(stat.slice(stat.lastIndexOf(")") + 2)[0]);
        } catch (error) {
          if (error.code === "ENOENT") return false;
          throw error;
        }
      }
      for (const [mode, command] of [
        ["simple", "echo READY $$; exec sleep 15"],
        ["ignore", "trap '' TERM; echo READY $$; exec sleep 15"],
        ["tree", "sleep 15 & echo READY $!; wait"],
        ["timeout", "trap '' TERM; sleep 15 & echo READY $!; wait"],
      ]) {
        let marker;
        extras.onPartialOutput = item => {
          marker = item.contextItems[0].content.match(/READY (\d+)/);
        };
        scope.DEFAULT_TOOL_TIMEOUT_MS = mode === "timeout" ? 1500 : 120000;
        const task = dispatch({ command });
        const start = Date.now();
        while (!marker && Date.now() - start < 3000) await delay(25);
        assert(marker, "No ready marker for " + mode);
        const pid = Number(marker[1]);
        assert(launched.pid > 1 && alive(pid));
        assert.equal(fs.readFileSync("/proc/" + launched.pid + "/stat", "utf8")
          .split(") ")[1].split(" ")[2], String(launched.pid));
        if (mode !== "timeout") await scope.killTerminalProcess(id);
        const [result] = await task;
        assert.match(result.status, mode === "timeout" ? /timed out/ : /cancelled/);
        assert(Date.now() - start < 10000, "Slow cancellation for " + mode);
        for (let i = 0; i < 20 && alive(pid); i++) await delay(25);
        assert(!alive(pid) && !alive(launched.pid), "Survivor in " + mode);
        assert.equal(running.size, 0);
        console.log("Passed live Linux process group test", mode);
      }
    } else {
      console.log("Skipped real process group tests (Linux only)");
    }
  }
}
test().catch(err => { console.error(err); process.exitCode = 1; });
