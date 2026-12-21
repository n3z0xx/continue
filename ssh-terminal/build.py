"""Reproduce the unofficial SSH fork VSIX from the pinned original. No network access."""
import hashlib
import json
import sys
import zipfile
from textwrap import indent
from pathlib import Path

PIN = "0c56ab1145eaac53bc58b9a1dd8d9343ea1201057149d2871f22c4a215f0102f"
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


def patch_js(js):
    # Reuse the fork's small TypeScript additions. Only erase their annotations
    # and map the two identifiers renamed in the upstream esbuild bundle.
    host = source("extensions/vscode/src/VsCodeIde.ts",
                  "  getSshTerminalCwd(): string {", "  getIdeInfo()")
    host = replace(host, "getSshTerminalCwd(): string", "getSshTerminalCwd()")
    host = replace(host, ".get<boolean>", ".get").replace("vscode.", "vscode39.")
    anchor = '      getIdeInfo() {\n        return Promise.resolve({\n          ideType: "vscode",'
    js = replace(js, anchor, indent(host, "    ") + "\n" + anchor)

    path = "core/tools/implementations/runTerminalCommand.ts"
    guard = source(path, "  let sshCwd:", "        return new Promise")
    guard = replace(guard, "let sshCwd: string | undefined;", "let sshCwd;")
    signal = source(path, "              if (sshCwd && code === null)", '                const status = "Command completed"')
    signal = replace(signal, "resolve([", "resolve7([")
    start = js.index("    runTerminalCommandImpl = async (args2, extras) => {")
    end = js.index('                  const status = "Command completed";', start)
    body = js[start:end]
    original = (
        "      if (LOCAL_ONLY.includes(ideInfo.remoteName)) {\n"
        "        if (extras.onPartialOutput) {\n"
        "          try {\n"
        "            const workspaceDirs = await extras.ide.getWorkspaceDirs();\n"
        "            const cwd = resolveWorkingDirectory(workspaceDirs);"
    )
    body = replace(body, original, indent(guard, "    "))
    body = replace(body, 'childProc.on("close", (code) => {',
                   'childProc.on("close", (code, signal) => {')
    body = replace(body, "                  if (!code || code === 0) {", indent(signal, "    "))
    js = js[:start] + body + js[end:]

    # Keep thought deltas out of the selected-code diff and its generated-text counter.
    # Preserve the upstream output guard and every tool permission check.
    start = js.index("async function* recursiveStream(llm,")
    end = js.index("function shouldInjectApplyToken(", start)
    body = replace(js[start:end], "      yield chunk;\n      const rendered = renderChatMessage(chunk);",
                   '      // Local edit fix for chat models emitting separate thought deltas.\n'
                   '      if (type === "edit" && chunk.role === "thinking") continue;\n'
                   '      yield chunk;\n      const rendered = renderChatMessage(chunk);')
    return js[:start] + body + js[end:]


def build(src, dst):
    if hashlib.sha256(src.read_bytes()).hexdigest() != PIN:
        raise ValueError("Expected the original Continue 1.2.18 Linux x64 VSIX. Hash mismatch.")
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
        manifest = z.read("extension.vsixmanifest").decode()
        manifest = replace(manifest, "<DisplayName>"+old+"</DisplayName>", "<DisplayName>"+DISPLAY+"</DisplayName>")
        desc = '<Description xml:space="preserve">'
        prefix, suffix = manifest.split(desc)
        manifest = prefix + desc + NOTICE + "</Description>" + suffix.split("</Description>", 1)[1]
        updates = {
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
