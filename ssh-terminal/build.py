"""Reproduce the unofficial SSH fork VSIX from the pinned original. No network access."""
import hashlib
import json
import subprocess
import sys
import zipfile
from textwrap import indent
from pathlib import Path

PIN = "e06893353f943dd4ed87d5438474d77ea850e6033abdf2c0694e42cb754c4c22"
ROOT = Path(__file__).resolve().parents[1]
PACKAGE = json.loads((ROOT / "extensions/vscode/package.json").read_text(encoding="utf8"))
DISPLAY = PACKAGE["displayName"]
NOTICE = PACKAGE["description"]


def source(path, start, end):
    text = (ROOT / path).read_text(encoding="utf8")
    pos = text.index(start)
    return text[pos:text.index(end, pos)].rstrip()


def replace(text, old, new, count=1):
    if text.count(old) != count:
        raise ValueError("Unexpected upstream source: " + old)
    return text.replace(old, new)


def compile_ts(fragment):
    """Erase annotations using Node 22.13+ without installing npm dependencies."""
    code = (
        "const fs = require('node:fs');"
        "const {stripTypeScriptTypes} = require('node:module');"
        "process.stdout.write(stripTypeScriptTypes(fs.readFileSync(0,'utf8'), {mode:'strip'}));"
    )
    result = subprocess.run(
        ["node", "--no-warnings", "-e", code],
        input=fragment, encoding="utf-8", capture_output=True,
    )
    if result.returncode:
        sys.exit("Node TypeScript stripping failed. Try Node.js 24 LTS.\n" + result.stderr)
    return "\n".join(line.rstrip() for line in result.stdout.splitlines())


def patch_previews(js):
    # Resolve the pinned bundle's renamed imports. Keep only the constructors
    # with TypeScript parameter properties, which require transform mode.
    root = ROOT / "extensions/vscode/src"
    ts = (root / "diff/vertical/handler.ts").read_text(encoding="utf8")
    handler = compile_ts(ts[ts.index("class VerticalDiffHandler {"):])
    handler = replace(handler, "await writeFile(", 'await require("node:fs/promises").writeFile(')
    handler = replace(handler, "await realpath(", 'await require("node:fs/promises").realpath(', 2)
    handler = handler.replace("hostPath.", 'require("node:path").')
    start = js.index("    VerticalDiffHandler = class {")
    end = js.index("\n    };\n  }\n});", start)
    js = js[:start] + "    VerticalDiffHandler = " + handler.replace("vscode.", "vscode18.").replace('"vscode18.diff"', '"vscode.diff"').rstrip()[:-1] + js[end:]
    for path, first, anchor, vs in [
        ("diff/vertical/manager.ts", "  getHandlerForFile(", "      createVerticalDiffHandler(fileUri,", "vscode19"),
        ("apply/ApplyManager.ts", "  async applyToFile(", "      async applyToFile({", "vscode37"),
    ]:
        ts = (root / path).read_text(encoding="utf8")
        cls = compile_ts("class Preview {\n" + ts[ts.index(first):])
        methods = cls.split("\n", 1)[1].rstrip()[:-1].rstrip()
        start = js.index(anchor)
        end = js.index("\n    };\n  }\n});", start)
        js = js[:start] + indent(methods.replace("vscode.", vs + "."), "    ") + js[end:]
    js = replace(js, "          void processDiff(", "          await processDiff(", 2)
    start = js.index('        this.onWebview("edit/sendPrompt",')
    end = js.index('        this.onWebview("edit/clearDecorations",', start)
    inline = source("extensions/vscode/src/extension/VsCodeMessenger.ts",
                    '    this.onWebview("edit/sendPrompt",', '    this.onWebview("edit/clearDecorations",')
    js = js[:start] + indent(inline.replace("vscode.", "vscode39."), "    ") + "\n" + js[end:]
    start = js.index("async function processDiff(action,")
    end = js.index("var init_processDiff", start)
    ts = (ROOT / "extensions/vscode/src/diff/processDiff.ts").read_text(encoding="utf8")
    return js[:start] + compile_ts(ts[ts.index("export async function processDiff") + 7:]) + "\n" + js[end:]


def patch_js(js):
    host = source("extensions/vscode/src/VsCodeIde.ts",
                  "  getSshTerminalCwd(): string {", "  getIdeInfo()")
    host = replace(host, "getSshTerminalCwd(): string", "getSshTerminalCwd()")
    host = replace(host, ".get<boolean>", ".get").replace("vscode.", "vscode35.")
    anchor = '      getIdeInfo() {\n        return Promise.resolve({\n          ideType: "vscode",'
    js = replace(js, anchor, indent(host, "    ") + "\n" + anchor)

    path = "core/tools/implementations/runTerminalCommand.ts"
    runner = source(path, "function runSshCommand(", "// SSH fork.")
    schema = source("core/tools/index.ts", "function sshForegroundTool(", "// I'm writing")
    # Use the same functions as the source build. Resolve esbuild's renamed import.
    functions = compile_ts(runner + "\n" + schema)
    functions = "function runSshCommand(command, cwd, extras) {" + functions.split("{", 1)[1]
    functions = replace(functions, "childProcess.spawn(", "import_node_child_process3.default.spawn(")
    entry = "function getDecodedOutput(data4) {"
    js = replace(js, entry, functions + "\n" + entry)
    guard = source(path, '  const toolCallId = extras.toolCallId || "";', "  if (LOCAL_ONLY.includes")
    guard = guard.replace("isProcessRunning(toolCallId)", "processTerminalForegroundStates.has(toolCallId)")
    anchor = '      const ideInfo = await extras.ide.getIdeInfo();\n      const toolCallId = extras.toolCallId || "";\n      if (LOCAL_ONLY.includes(ideInfo.remoteName)) {'
    js = replace(js, anchor, indent(guard, "    ") + "\n      if (LOCAL_ONLY.includes(ideInfo.remoteName)) {")
    js = replace(js, 'function markProcessAsRunning(toolCallId, process9, onPartialOutput, currentOutput = "") {',
                 'function markProcessAsRunning(toolCallId, process9, onPartialOutput, currentOutput = "", stopForeground) {')
    js = replace(js, "    process: process9,\n    onPartialOutput,\n    currentOutput\n",
                 "    process: process9,\n    onPartialOutput,\n    currentOutput,\n    stopForeground\n")
    anchor = "  if (processInfo && !processInfo.process.killed) {"
    js = replace(js, anchor, "  if (processInfo?.stopForeground) return processInfo.stopForeground();\n  if (processInfo?.process && !processInfo.process.killed) {")
    anchor = "  processTerminalBackgroundStates.set(toolCallId, true);"
    js = replace(js, anchor, "  if (processTerminalForegroundStates.get(toolCallId)?.stopForeground) return;\n" + anchor)

    js = replace(js, "getBaseToolDefinitions = () => [", "getBaseToolDefinitions = (remoteName) => [")
    js = replace(js, "      runTerminalCommandTool,\n      globSearchTool,",
                 '      remoteName === "ssh-remote" ? sshForegroundTool(runTerminalCommandTool) : runTerminalCommandTool,\n      globSearchTool,')
    js = replace(js, "tools: getBaseToolDefinitions(),", "tools: getBaseToolDefinitions(ideInfo.remoteName),", 2)
    anchor = '<script>window.ide = "vscode"</script>'
    js = replace(js, anchor, anchor + '\n        <script>window.continueSshForegroundOnly = ${vscode16.env.remoteName === "ssh-remote"}</script>')

    start = js.index("async function* recursiveStream(llm,")
    end = js.index("function shouldInjectApplyToken(", start)
    anchor = '  const injectApplyToken = type === "apply" && shouldInjectApplyToken(llm);'
    normalize = source("core/edit/recursiveStream.ts", '  if (typeof prompt === "string" && llm.supportsCompletions', "  const injectApplyToken")
    body = replace(js[start:end], anchor, normalize.replace("prompt", "prompt2") + "\n" + anchor)
    anchor = "      yield chunk;\n      const rendered = renderChatMessage(chunk);"
    body = replace(body, anchor, '      if (chunk.role === "thinking") continue;\n' + anchor)
    return patch_previews(js[:start] + body + js[end:])


def patch_gui(gui):
    start = gui.index('xa("edit/streamResponse",')
    end = gui.index('Pf=xa("edit/exit",', start)
    thunk = gui[start:end]
    thunk = replace(thunk, "n(ENe());const{selectedContextItems", 'n(ENe());let sent=false,cancelled=false;const reject=event=>{if(event.key!=="Backspace"||!event.shiftKey||!(event.ctrlKey||event.metaKey))return;event.preventDefault();event.stopPropagation();cancelled=true;if(sent)r.ideMessenger.post("rejectDiff",{filepath:t[0].filepath})};window.addEventListener("keydown",reject,true);try{const{selectedContextItems')
    thunk = replace(thunk, ',l=await r.ideMessenger.request("edit/sendPrompt"', ';if(cancelled){n(Pf({}));return}sent=true;const l=await r.ideMessenger.request("edit/sendPrompt"')
    thunk = replace(thunk, 'if(n(Hg()),l.status==="error")throw new Error(l.error)', 'if(l.status==="error")throw new Error(l.error)}finally{window.removeEventListener("keydown",reject,true);n(Hg())}')
    gui = gui[:start] + thunk + gui[end:]
    anchor = 'f?"Running":r,f&&a&&b.jsx("a",{href:"#",onClick:'
    gui = replace(gui, anchor, anchor.replace("f&&a&&", "f&&a&&!window.continueSshForegroundOnly&&"))
    anchor = '"chat/moveTerminalProcessToBackground",async({toolCallId:e},{dispatch:t,getState:n,extra:r})=>{'
    gui = replace(gui, anchor, anchor + "if(window.continueSshForegroundOnly)return;")
    gui = replace(gui, "n.status=t.status??n.status,n.numDiffs=t.numDiffs",
                  "n.applyError=t.applyError,n.status=t.status??n.status,n.numDiffs=t.numDiffs")
    anchor = 'b.jsx("span",{className:"xs:inline hidden",children:"Apply"})'
    gui = replace(gui, anchor, 'e.applyState?.applyError?b.jsxs("span",{role:"alert",title:e.applyState.applyError,className:"text-error whitespace-normal",children:[e.applyState.applyError," Retry"]}):' + anchor)
    anchor = 'const a=i.status!=="canceled";A2(i,a,!0,r.ideMessenger);'
    return replace(gui, anchor, 'if(e.applyError&&i.status!=="canceled"){const toolCallId=e.toolCallId;t(Wx({toolCallId}));t(Uc({toolCallId,contextItems:[{name:"Apply failed",description:"",content:e.applyError}]}));t(q4({toolCallId}));return;}' + anchor)


def build(src, dst):
    if hashlib.sha256(src.read_bytes()).hexdigest() != PIN:
        raise ValueError("Expected the original Continue 2.0.0 Linux x64 VSIX. Hash mismatch.")
    compile_ts("const probe: number = 1;")
    with zipfile.ZipFile(src) as z:
        pkg = json.loads(z.read("extension/package.json"))
        old = pkg["displayName"]
        pkg["displayName"] = DISPLAY
        pkg["description"] = NOTICE
        def settings(package):
            cfg = package["contributes"]["configuration"]
            if isinstance(cfg, list):
                cfg = next(c for c in cfg if "continue.enableTabAutocomplete" in c["properties"])
            return cfg["properties"]

        key = "continue.enableSshCommandCapture"
        settings(pkg)[key] = settings(PACKAGE)[key]
        pkg["contributes"]["menus"]["editor/title"][:0] = PACKAGE["contributes"]["menus"]["editor/title"][:2]
        next(c for c in pkg["contributes"]["commands"] if c["command"] == "continue.acceptDiff")["icon"] = "$(check)"
        manifest = z.read("extension.vsixmanifest").decode()
        manifest = replace(manifest, "<DisplayName>"+old+"</DisplayName>", "<DisplayName>"+DISPLAY+"</DisplayName>")
        desc = '<Description xml:space="preserve">'
        prefix, suffix = manifest.split(desc)
        manifest = prefix + desc + NOTICE + "</Description>" + suffix.split("</Description>", 1)[1]
        updates = {
            "extension/gui/assets/index.js": patch_gui(z.read("extension/gui/assets/index.js").decode()).encode(),
            "extension/out/extension.js": patch_js(z.read("extension/out/extension.js").decode()).encode(),
            "extension/package.json": json.dumps(pkg, ensure_ascii=False, indent=2).encode(),
            "extension.vsixmanifest": manifest.encode()
        }
        with zipfile.ZipFile(dst, "x") as out:
            for info in z.infolist():
                out.writestr(info, updates[info.filename] if info.filename in updates else z.read(info))
    print(hashlib.sha256(dst.read_bytes()).hexdigest(), dst)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("python3 build.py original-linux-x64.vsix new-output.vsix")
    build(Path(sys.argv[1]), Path(sys.argv[2]))
