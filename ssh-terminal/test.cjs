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
  for (const mode of ["edit", "apply"]) for (const prompt of ["edit", ruled]) {
    model.completionOptions.maxTokens = 20;
    assert.equal(await collect(prompt, mode), "value = 2\n");
    model.completionOptions.maxTokens = 8;
    await assert.rejects(collect(prompt, mode), /Token limit reached/);
  }
  assert.equal(requests, 8);
  model.completionOptions.maxTokens = 32;
  model._llmOptions.useLegacyCompletionsEndpoint = true;
  assert.equal(await collect("edit", "apply"), "plain completion");
  assert.equal(await collect("edit"), "plain completion");
  console.log("Passed OpenAI edit and Apply deltas, both prompt forms, output limits and legacy routing");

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
  child = null;
  const early = dispatch();
  const duplicate = dispatch();
  await scope.killTerminalProcess(extras.toolCallId);
  await assert.rejects(duplicate, /Duplicate active/);
  assert.match((await early)[0].status, /cancelled before launch/);
  assert.equal(child, null);
  const unicode = await begin();
  await assert.rejects(dispatch(), /Duplicate active/);
  assert.equal(scope.processTerminalForegroundStates.get(extras.toolCallId).process, child);
  console.log("Passed Stop before host lookup and overlapping tool IDs");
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
  extras.onPartialOutput = () => {};
  const flush = await begin();
  child.stdout.write("first");
  child.stdout.write("second");
  assert(timers.size >= 2);
  child.emit("close", 0);
  assert.equal((await flush.result)[0].content, "firstsecond");
  assert.equal(timers.size, 0);
  delete extras.onPartialOutput;
  const failed = await begin();
  child.emit("error", new Error("spawn failed"));
  await assert.rejects(failed.result, /spawn failed/);
  assert.equal(timers.size + running.size, 0);
  Object.assign(scope, { setTimeout, clearTimeout });
  console.log("Passed group cancellation, repeated Stop, timeout, descendants and tracking");

  const watchdog = setTimeout(() => assert.fail("Preview tests timed out"), 5000);
  try { await testPreviews(); } finally { clearTimeout(watchdog); }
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

// Load the exact VSIX dispatcher, manager, handler and command. The source
// document, VS Code tab API and model line stream are controlled test doubles.
async function testPreviews() {
  class Uri {
    constructor({scheme, path}) { Object.assign(this, {scheme, path, fsPath:path}); }
    static from(parts) { return new Uri(parts); }
    static parse(value) { const i = value.indexOf(":"); return new Uri({scheme:value.slice(0,i), path:value.slice(i+1)}); }
    toString() { return this.scheme + ":" + this.path; }
  }
  class Range {
    constructor(a,b,c,d) { this.start={line:a,character:b}; this.end={line:c,character:d}; }
    get isEmpty() { return this.start.line === this.end.line && this.start.character === this.end.character; }
  }
  class TabInputTextDiff { constructor(original, modified) { Object.assign(this,{original,modified}); } }
  const listeners = new Set(), tabs = [], states = [], errors = [];
  let provider, editor, proposed, controller, opening;
  const host = {
    Uri, Range, TabInputTextDiff, TabInputText:class {}, EndOfLine:{LF:1,CRLF:2},
    window: {
      showErrorMessage: msg => errors.push(msg),
      showTextDocument: async doc => {
        assert.equal(editor.document, doc);
        return host.window.activeTextEditor = editor;
      },
      tabGroups: {
        all:[{tabs}],
        onDidChangeTabs(fn) { listeners.add(fn); return {dispose:()=>listeners.delete(fn)}; },
        async close(closed) {
          for (const tab of closed) {
            assert(tabs.includes(tab));
            tabs.splice(tabs.indexOf(tab), 1);
          }
          for (const fn of listeners) fn({closed});
          host.window.activeTextEditor = editor;
          return true;
        },
      },
    },
    workspace: {
      textDocuments:[],
      registerTextDocumentContentProvider(scheme, p) {
        assert.equal(scheme,"continue-review"); provider = p; return {dispose(){}};
      },
    },
    commands: {
      async executeCommand(name, left, right) {
        if (name === "setContext") return;
        assert.equal(name,"vscode.diff");
        assert.equal(provider.provideTextDocumentContent(left),right.path.endsWith("/module.py")?editor.document.getText():"");
        proposed = provider.provideTextDocumentContent(right);
        assert.equal(right.scheme,"continue-review");
        if (opening) await opening();
        tabs.push({input:new TabInputTextDiff(left,right)});
        host.window.activeTextEditor = {document:{uri:right}};
      },
    },
  };
  const outDir = path.resolve(path.dirname(process.argv[2]));
  const Parser = new Function("__commonJS","init_importMetaUrl","require","__dirname","__filename",
    section("var require_tree_sitter = __commonJS(", "// ../../core/util/treeSitter.ts") +
    "\nreturn require_tree_sitter();")(policy.__commonJS,()=>{},require,outDir,process.argv[2]);
  await Parser.init();
  const languages = {};
  for (const [ext,language] of Object.entries({py:"python",ts:"typescript",js:"javascript"})) {
    languages[ext] = await Parser.Language.load(path.join(outDir,"tree-sitter-wasms","tree-sitter-"+language+".wasm"));
  }
  const ctx = {
    require, setTimeout, EDIT_MODE_STREAM_ID:"edit",
    getParserForFile:async file=>{
      const language=languages[file.split(".").pop()];
      if(!language)return;
      const parser=new Parser();
      parser.setLanguage(language);
      return parser;
    },
    vscode18:host,vscode19:host,vscode37:host, Error, console,
    INFINITE_STREAM_SAFETY:0.9, countTokens:x=>x.length,
    getMarkdownLanguageTagForFile:()=>"python",getUriPathBasename:()=>"module.py",
    pruneLinesFromTop:x=>x,pruneLinesFromBottom:x=>x,
    ApplyAbortManager:{getInstance:()=>({get:()=>controller,abort:()=>controller.abort()})},
    editOutcomeTracker:{recordEditOutcome(){}},DataLogger:{getInstance(){}},
  };
  vm.runInNewContext([
    section("async function* streamLines(streamCompletion,", "async function* generateLines("),
    section("async function* streamDiff(oldLines,", "var init_streamDiff"),
    section("async function* recursiveStream(llm,", "function appendTokenToLastMessage("),
    section("VerticalDiffHandler = class VerticalDiffHandler", "\n  }\n});"),
    section("VerticalDiffManager = class {", "\n  }\n});"),
    section("ApplyManager = class {", "\n  }\n});", js.indexOf("// src/apply/ApplyManager.ts")),
    section("async function processDiff(", "var init_processDiff"),
  ].join("\n"),ctx);
  const protocol = {request:async (name, data)=>{ if (name === "updateApplyState") states.push(data); }};
  const manager = new ctx.VerticalDiffManager(protocol,{clear(){}},{});
  manager.trackEditInteraction = async()=>{};
  const llm = {model:"test",contextLength:8192};
  const apply = new ctx.ApplyManager({}, protocol, manager,
    {loadConfig:async()=>({config:{selectedModelByRole:{chat:llm}}})});
  const base = "import math\n\ndef twice(n):\n    return n + n\n\ndef rounded(n):\n    return round(n)\n";
  const updated = base.replace("n + n","2 * n");
  const fragment = "def twice(n):\n    return 2 * n";
  function deferred() { let resolve; const promise = new Promise(r=>resolve=r); return {promise,resolve}; }
  const scenarios = ["empty","thoughtOnly","blank","fullInsideSelection","broad","selected",
    "afterDelay","dirtyReject","dirtyAccept","accept","stale","staleGeneration","before",
    "mid","opening","closedTab","ctrlI","unchanged","token","dropped","emptyFile","instant","search","crlf"];
  for (const stage of scenarios) {
    states.length=errors.length=0;
    controller=new AbortController();
    proposed=opening=undefined;
    const start = deferred(), release = deferred();
    const scoped = ["fullInsideSelection","broad","selected"].includes(stage);
    const dirty = stage.startsWith("dirty");
    const initial = stage === "emptyFile" ? "" : stage === "crlf" ? base.replaceAll("\n","\r\n") : base;
    let text=initial, disk=initial, writes=0, saves=0;
    if (dirty) text += "# unsaved\n";
    const original=text;
    const doc = {
      uri:Uri.parse("file:/module.py"),version:9,isDirty:dirty,eol:stage==="crlf"?2:1,
      get lineCount(){return text.split("\n").length;},
      validateRange:r=>r,
      offsetAt(p) {
        const a=text.split("\n");
        if(p.line>=a.length)return text.length;
        return a.slice(0,p.line).reduce((n,s)=>n+s.length+1,0)+Math.min(p.character,a[p.line].length);
      },
      getText(r){return r?text.slice(this.offsetAt(r.start),this.offsetAt(r.end)):text;},
      async save(){saves++;disk=text;this.isDirty=false;return true;},
    };
    editor=host.window.activeTextEditor={
      document:doc,selection:scoped?new Range(2,0,4,0):new Range(0,0,0,0),
      async edit(fn){
        writes++;
        fn({replace(r,value){text=text.slice(0,doc.offsetAt(r.start))+value+text.slice(doc.offsetAt(r.end));}});
        doc.version++;doc.isDirty=true;
        return true;
      },
    };
    const source=doc.uri.toString();
    const settle=(action,target)=>ctx.processDiff(action,{}, {}, {}, manager,target);
    const wait=async()=>{start.resolve();await release.promise;};
    if(stage==="opening")opening=wait;
    async function* output(){
      if(stage==="before")await wait();
      yield {type:"old",line:"old"};
      if(stage==="mid"||stage==="staleGeneration")await wait();
      if(stage==="token")throw Error("Token limit reached");
      if(stage==="dropped")throw Error("Premature close");
      const response=stage==="unchanged"?base:stage==="blank"?"  \n ":
        stage==="selected"||stage==="ctrlI"?fragment:stage==="broad"?"many\n".repeat(25):
        updated+(dirty?"# unsaved\n":"");
      for(const line of response.trimEnd().split("\n"))yield {type:"new",line};
    }
    ctx.streamDiffLines=(options,model,signal,override)=>{
      if(stage==="empty"||stage==="thoughtOnly") {
        const response = {
          completionOptions:{maxTokens:10},
          async *streamChat() {
            if(stage==="thoughtOnly")yield {role:"thinking",content:"SENTINEL".repeat(256)};
          },
        };
        const completion=ctx.recursiveStream(response,controller,"apply",[{role:"user",content:"edit"}]);
        return ctx.streamDiff(options.highlighted.split("\n"),ctx.streamLines(completion));
      }
      if(scoped) {
        assert.match(override[0].content,/ONLY the replacement/);
        assert(!override[0].content.includes("rounded"));
      }
      return output();
    };
    ctx.applyCodeBlock=async()=>{
      assert(!scoped,"selection entered full-file path");
      return {isInstantApply:stage==="instant",diffLinesGenerator:output()};
    };
    const run=stage==="ctrlI"?manager.streamEdit({input:"change",llm,streamId:stage,
      range:new Range(2,0,4,0),isApply:false}):
      apply.applyToFile({streamId:stage,filepath:source,text:stage==="search"?updated:fragment,isSearchAndReplace:stage==="search"});
    if(["before","mid","opening","staleGeneration"].includes(stage)){
      await Promise.race([start.promise,run]);
      if(stage==="staleGeneration"){text+="manual";doc.version++;}
      else {
        if(stage==="opening")host.window.activeTextEditor=undefined;
        await settle("reject",stage==="opening"?undefined:source);
        assert(controller.signal.aborted);
      }
      release.resolve();
    }
    await run;
    assert.equal(writes+saves,0,stage+" wrote before Accept");
    assert.equal(disk,initial);
    const failure={empty:/No source/,thoughtOnly:/No source/,blank:/No source/,fullInsideSelection:/exceeds selection/,
      broad:/exceeds selection/,unchanged:/No changes/,token:/Token limit/,dropped:/interrupted/,staleGeneration:/Document changed/}[stage];
    if(failure){
      assert.match(states.at(-1)?.applyError??"",failure,stage);
      assert.equal(tabs.length,0);
      await settle("accept",source);
    }else if(!["before","mid","opening"].includes(stage)){
      assert.equal(tabs.length,1,stage+" "+errors.join());
      assert.equal(states.at(-1).status,"done");
      const expected=stage==="emptyFile"?fragment:original.replace("n + n","2 * n");
      assert.equal(proposed,expected,stage);
      if(stage==="closedTab"){
        await host.window.tabGroups.close([...tabs]);
        await new Promise(r=>setImmediate(r));
      }else if(stage==="dirtyReject"||stage==="afterDelay"){
        if(stage==="afterDelay"&&doc.isDirty)await doc.save();
        await settle("reject",tabs[0].input.modified);
        assert.equal(doc.isDirty,dirty);
      }else{
        if(stage==="stale"){text+="manual";doc.version++;}
        await Promise.all([settle("accept"),settle("accept",source)]);
        if(stage==="stale")assert.match(states.at(-1).applyError,/Document changed/);
        else {
          assert.equal(text,expected,stage);
          assert.equal(writes,1);
          assert.equal(saves,dirty?0:1);
          assert.equal(disk,dirty?initial:expected);
        }
      }
    }
    if(!writes) {
      assert.equal(text,original+(stage.startsWith("stale")?"manual":""),stage);
      assert.equal(saves,0);
    }
    assert.equal(manager.getHandlerForFile(source),undefined,stage);
    assert.equal(tabs.length+listeners.size+ctx.VerticalDiffHandler.contents.size,0,stage);
  }
  // Probe real WASM declarations independently of the scripted model adapter.
  const validate = async (ext, prefix, selected, suffix, reply) => {
    const receiver = {document:{uri:{path:"fixture."+ext}},closed:false};
    await ctx.VerticalDiffHandler.prototype.assertSelection.call(receiver,reply,prefix,suffix,selected);
  };
  const pyBefore="import math\n\ndef square(n):\n    return n ** 2\n\n";
  const pyOld="def twice(n):\n    return n + n\n";
  const pyAfter="\ndef rounded(n):\n    return math.ceil(n)\n";
  const reformatted="from math import ceil\ndef square( n ):\n    return n**2\ndef twice(n):\n    return n * 2\ndef rounded( n ):\n    return ceil(n)\n";
  const scoped=reply=>validate("py",pyBefore,pyOld,pyAfter,reply);
  await assert.rejects(scoped(reformatted),/exceeds selection/);
  await assert.rejects(scoped(pyBefore+fragment+"\n"+pyAfter),/exceeds selection/);
  await assert.rejects(scoped("def square( n ):\n    return n**2\n"),/exceeds selection/);
  await scoped("def twice(n):\n    if n != 2:\n        return n * 2\n    return n ** 2\n");
  await scoped("def twice(n):\n"+"    # additional explanation\n".repeat(13)+"    return n * 2\n");
  await scoped("def twice(n):\n    def helper(x):\n        return x * 2\n    return helper(n)\n");
  await validate("py",pyBefore+"def twice(n):\n    return ","n + n","\n"+pyAfter,"n * 2");
  for (const ext of ["ts","js"]) {
    const args=[ext,"class Counter {\n  square(n) { return n*n; }\n",
      "  twice(n) { return n+n; }\n","  rounded(n) { return Math.ceil(n); }\n}\n"];
    await validate(...args,"  twice(n) { return n*2; }\n");
    await assert.rejects(validate(...args,"  twice(n){return n*2;}\n  square( n ){ return n**2; }\n"),/exceeds selection/);
    await assert.rejects(validate(...args,"  rounded( n ){ return n*2; }\n"),/exceeds selection/);
  }
  await validate("ts","@Component({selector: 'x-app'})\nexport class App {\n",
    "  twice(n: number) { return n+n; }\n","  count = signal(0);\n}\n",
    "  twice(n: number) { return n*2; }\n");
  await assert.rejects(validate("none",pyBefore,pyOld,pyAfter,reformatted),/exceeds selection/);
  console.log("Passed bundled Python, TypeScript, JavaScript scope tests and fallback");

  // Stop before the configuration promise settles, while another editor is
  // active, with no editor during tab activation and across ticket reuse.
  const source=editor.document.uri.toString();
  const gate=deferred();
  let launched=false;
  const startup=manager.submitInline(source,async cancelled=>{
    await gate.promise;
    if(!cancelled())launched=true;
  });
  const unrelated=Uri.parse("file:/unrelated.py");
  host.window.activeTextEditor={document:{uri:unrelated}};
  await ctx.processDiff("reject",{}, {}, {}, manager);
  assert(manager.pending.has(source));
  host.window.activeTextEditor=undefined;
  const second=manager.reserve(unrelated.toString(),"second");
  await ctx.processDiff("reject",{}, {}, {}, manager);
  assert.equal(manager.pending.size,2);
  second.release();
  await ctx.processDiff("reject",{}, {}, {}, manager);
  const retry=manager.reserve(source,"retry");
  gate.resolve();
  await startup;
  assert.equal(launched,false);
  assert.equal(manager.pending.size,1);
  retry.release();
  assert.equal(manager.pending.size,0);
  host.window.activeTextEditor=editor;
  assert.match(manager.message(Error("HTTP 400: bad request")),/HTTP 400/);
  assert.match(manager.message({response:{status:503}}),/HTTP 503/);
  assert.match(manager.message(Error("429 Too Many Requests")),/HTTP 429/);
  assert(gui.includes('window.addEventListener("keydown",reject,true)'));
  assert(gui.includes('window.removeEventListener("keydown",reject,true)'));
  console.log("Passed cold cancellation, ambiguous focus, ticket reuse and HTTP feedback");

  // Exercise the shipped webview listener both before and after the
  // host request. The editor may not yet have a shortcut context.
  for (const phase of ["setup","sent"]) {
    const ready=deferred(), resume=deferred();
    let listener, requests=0, rejects=0;
    const window = {
      addEventListener(name,fn,capture){assert.equal(name,"keydown");assert(capture);listener=fn;},
      removeEventListener(name,fn){assert.equal(fn,listener);listener=undefined;},
    };
    const start=gui.indexOf('xa("edit/streamResponse",');
    const end=gui.indexOf('Pf=xa("edit/exit",',start);
    assert(start>=0&&end>start);
    const thunk=vm.runInNewContext(gui.slice(start,end-1), {
      window, xa:(name,fn)=>fn, xH:fn=>fn(), ENe:()=>{}, Hg:()=>{}, Pf:()=>{}, u2:s=>s,
      kNe:async()=>{if(phase==="setup"){ready.resolve();await resume.promise;}return {selectedContextItems:[],content:"test"};},
    });
    const messenger={
      request:async()=>{requests++;ready.resolve();await resume.promise;return {status:"success"};},
      post:(name,data)=>{assert.equal(name,"rejectDiff");assert.equal(data.filepath,source);rejects++;},
    };
    const run=thunk({editorState:{},codeToEdit:[{filepath:source}]},{dispatch:x=>x,getState:()=>({}),extra:{ideMessenger:messenger}});
    await Promise.race([ready.promise,run]);
    listener({key:"Backspace",shiftKey:true,ctrlKey:true,preventDefault(){},stopPropagation(){}});
    resume.resolve();await run;
    assert.equal(listener,undefined);
    assert.equal(requests,phase==="setup"?0:1);
    assert.equal(rejects,requests);
  }
  console.log("Passed webview cancellation before and during host dispatch");

  // Exclusive file creation using the host filesystem in a new private directory.
  const tmp=fs.mkdtempSync(path.join(require("node:os").tmpdir(),"continue-r5-"));
  host.workspace.isTrusted=true;
  host.workspace.getWorkspaceFolder=()=>({uri:{fsPath:tmp}});
  const create = new ctx.ApplyManager({fileExists:async()=>false}, protocol, manager, {});
  const actualShow = host.window.showTextDocument;
  const input="value = 8\n";
  const prevText=editor.document.getText();
  try {
    for(const mode of ["reject","accept","race","draft","draftAfter","sameName"]){
      const filename=path.join(tmp,mode+".py");
      const dest=Uri.from({scheme:"file",path:filename});
      let shown=0;
      host.window.showTextDocument=async uri=>{assert.equal(uri.fsPath,filename);shown++;};
      const draft={uri:Uri.from({scheme:"untitled",path:filename}),isDirty:true,getText:()=>"unsaved"};
      if(mode==="draft")host.workspace.textDocuments.push(draft);
      if(mode==="sameName")fs.writeFileSync(filename,"protected");
      host.window.activeTextEditor=editor;
      await create.applyToFile({streamId:"new-"+mode,filepath:dest.toString(),text:input});
      assert.equal(fs.existsSync(filename),mode==="sameName");
      if(mode==="draft"){
        assert.match(states.at(-1).applyError,/already open/);
        assert.equal(tabs.length,0);
      }else{
        assert.equal(tabs.length,1,mode+" "+errors.at(-1));
        assert.equal(proposed,input);
        if(mode==="race")fs.writeFileSync(filename,"protected");
        if(mode==="draftAfter")host.workspace.textDocuments.push(draft);
        await ctx.processDiff(mode==="reject"?"reject":"accept",{}, {}, {}, manager);
        if(mode==="accept")assert.equal(fs.readFileSync(filename,"utf8"),input);
        else if(mode==="race"||mode==="sameName"){
          assert.equal(fs.readFileSync(filename,"utf8"),"protected");
          assert.match(states.at(-1).applyError,/already exists/);
        }else assert(!fs.existsSync(filename));
      }
      assert.equal(shown,mode==="accept"?1:0);
      assert.equal(editor.document.getText(),prevText);
      assert.equal(tabs.length+listeners.size+manager.pending.size+manager.fileUriToHandler.size,0);
      host.workspace.textDocuments=[];
    }
  } finally {
    host.window.showTextDocument=actualShow;
    for (const name of ["accept.py","race.py","sameName.py"]) fs.rmSync(path.join(tmp,name),{force:true});
    fs.rmdirSync(tmp);
  }
  console.log("Passed virtual new-file review, exclusive creation, conflicting drafts and Reject");
  assert(gui.includes("n.applyError=t.applyError"));
  assert(gui.includes('role:"alert",title:e.applyState.applyError'));
  console.log("Passed "+scenarios.length+" virtual preview, scope, Apply, stale and Auto Save simulations");
}
