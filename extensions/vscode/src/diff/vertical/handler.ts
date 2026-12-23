import type { DiffLine } from "core";
import * as vscode from "vscode";
import { getParserForFile } from "core/util/treeSitter";
import { realpath, writeFile } from "node:fs/promises";
import * as hostPath from "node:path";

export interface VerticalDiffHandlerOptions {
  input?: string;
  streamId?: string;
  toolCallId?: string;
  selectedApply?: boolean;
  createUri?: vscode.Uri;
  onClose: () => void;
}

/** One read-only review. Only accept() may edit the source document. */
export class VerticalDiffHandler {
  static readonly scheme = "continue-review";
  private static serial = 0;
  private static contents = new Map<string, string>();
  private static provider?: vscode.Disposable;

  readonly document: vscode.TextDocument | undefined;
  readonly version: number;
  readonly original: string;
  readonly range: vscode.Range;
  readonly options: VerticalDiffHandlerOptions;
  readonly before: vscode.Uri;
  readonly after: vscode.Uri;
  private tabListener?: vscode.Disposable;
  private proposed?: string;
  private replacement?: string;
  private closed = false;
  private ready = false;
  private opening = false;
  stopProducer?: () => void;

  constructor(doc: vscode.TextDocument | undefined, range: vscode.Range, options: VerticalDiffHandlerOptions) {
    this.document = doc;
    this.version = doc?.version ?? 0;
    this.original = doc?.getText() ?? "";
    this.range = doc?.validateRange(range) ?? range;
    this.options = options;
    const id = Date.now() + "-" + ++VerticalDiffHandler.serial;
    const name = (options.createUri ?? doc!.uri).path.split("/").pop() || "source";
    const uri = (side: string) => vscode.Uri.from({
      scheme: VerticalDiffHandler.scheme, path: "/" + id + "/" + side + "/" + name,
    });
    this.before = uri("original");
    this.after = uri("proposed");
  }

  get streamId() { return this.options.streamId; }
  get isCancelled() { return this.closed; }
  get content() { return this.document?.getText() ?? this.proposed ?? ""; }
  get canAccept() { return this.ready && !this.closed; }

  owns(uri: string) {
    return uri === this.before.toString() || uri === this.after.toString();
  }

  private checkVersion() {
    if (!this.document) {
      const target = this.options.createUri!;
      if (vscode.workspace.textDocuments.some(doc =>
        (doc.uri.scheme === "file" || doc.uri.scheme === "untitled") && doc.uri.fsPath === target.fsPath)) {
        throw new Error("The target file or draft is already open. Review it before retrying.");
      }
      return;
    }
    if (this.document.isClosed || this.document.version !== this.version ||
        this.document.getText() !== this.original) {
      throw new Error("Document changed. Review the current text and retry.");
    }
  }

  // Parse both complete documents so indented selections and class members
  // have their original enclosing scope. Never parse an isolated fragment.
  private async assertSelection(text: string, prefix: string, suffix: string, selected: string) {
    const refuse = () => {
      throw new Error("Reply exceeds selection. Retry Apply without a selection or request only the replacement.");
    };
    const path = this.document!.uri.path;
    const parser = await getParserForFile(path);
    if (this.closed) {
      parser?.delete();
      return;
    }
    if (parser) {
      const inspect = (body: string) => {
        const tree = parser.parse(prefix + body + suffix);
        if (!tree) return undefined;
        try {
          if (tree.rootNode.hasError()) return undefined;
          const start = prefix.length, end = start + body.length;
          const outside: string[] = [];
          const roots: string[] = [];
          const stack = [{ node: tree.rootNode, parent: "" }];
          while (stack.length) {
            const { node, parent } = stack.pop()!;
            const isImport = /^(import_statement|import_from_statement|import_declaration|future_import_statement)$/.test(node.type);
            const declaration = /^(function_definition|function_declaration|generator_function_declaration|method_definition|method_declaration|class_definition|class_declaration|interface_declaration|type_alias_declaration|enum_declaration|function_item|variable_declarator|public_field_definition)$/.test(node.type);
            const name = declaration ? node.childForFieldName("name")?.text : undefined;
            let scope = parent;
            if (isImport || name) {
              const key = parent + "/" + (isImport ? "import" : "decl:" + name);
              if (node.startIndex >= start && node.endIndex <= end) {
                roots.push(key);
                // Helpers declared inside the replacement are not siblings.
                continue;
              }
              if (node.endIndex <= start || node.startIndex >= end) outside.push(key);
              scope = key;
            }
            for (const child of node.namedChildren) stack.push({ node: child, parent: scope });
          }
          return { outside, roots };
        } finally {
          tree.delete();
        }
      };
      try {
        const before = inspect(selected);
        const after = inspect(text);
        if (before && !after) refuse();
        if (before && after) {
          if (JSON.stringify(before.outside) !== JSON.stringify(after.outside)) refuse();
          const protectedNames = new Set(before.outside.filter(key => !key.endsWith("/import")));
          if (after.roots.some(key => protectedNames.has(key) && !before.roots.includes(key))) refuse();
          const counts = (roots: string[]) => roots.reduce((map, key) => {
            const kind = key.replace(/\/decl:[^/]+$/, "/decl");
            return map.set(kind, (map.get(kind) ?? 0) + 1);
          }, new Map<string, number>());
          const expected = counts(before.roots);
          const actual = counts(after.roots);
          if (expected.size !== actual.size || [...expected].some(([key, n]) => actual.get(key) !== n)) refuse();
          return;
        }
      } finally {
        parser.delete();
      }
    }
    // Diagnostic hosts can lack grammar assets. Match declaration signatures
    // and neighboring blocks, never individual shared statements or total size.
    const names = (s: string) => Array.from(s.matchAll(
      /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:def|class|function|interface|enum|const|let|var|fn)\s+([\w$]+)/gm,
    ), m => m[1]);
    const neighbors = new Set(names(prefix + "\n" + suffix));
    const old = names(selected), next = names(text);
    if (next.length !== old.length || next.some(name => neighbors.has(name) && !old.includes(name))) refuse();
    const compact = (s: string) => s.replace(/\s+/g, "");
    for (const side of [prefix, suffix]) {
      const block = compact(side);
      if (block.length >= 16 && compact(text).includes(block) && !compact(selected).includes(block)) refuse();
    }
  }

  private matches(tab: vscode.Tab) {
    const input = tab.input;
    return input instanceof vscode.TabInputTextDiff && input.modified.toString() === this.after.toString();
  }

  private async closeTabs() {
    const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs.filter(tab => this.matches(tab)));
    if (!tabs.length) return false;
    return vscode.window.tabGroups.close(tabs, true);
  }

  async run(stream: AsyncGenerator<DiffLine>, direct?: string) {
    const lines: DiffLine[] = [];
    for await (const line of stream) {
      if (this.closed) return;
      lines.push(line);
    }
    if (this.closed) return;
    this.checkVersion();
    const prefix = this.document ? this.original.slice(0, this.document.offsetAt(this.range.start)) : "";
    const suffix = this.document ? this.original.slice(this.document.offsetAt(this.range.end)) : "";
    const selected = this.document?.getText(this.range) ?? "";
    let text = direct ?? lines.filter(l => l.type !== "old").map(l => l.line).join("\n");
    if (!text.trim() || !text.replace(/^\s*\x60\x60\x60[^\n]*$/gm, "").trim()) {
      throw new Error("No source code returned. No deletion proposed. Retry with a code response.");
    }
    const eol = this.document?.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
    text = text.replace(/\r?\n/g, eol);
    if (direct === undefined) {
      if (selected.endsWith("\n") && !text.endsWith("\n")) text += eol;
      if (!selected.endsWith("\n") && suffix.startsWith(eol) && text.endsWith(eol)) {
        text = text.slice(0, -eol.length);
      }
    }
    if (this.options.selectedApply) {
      await this.assertSelection(text, prefix, suffix, selected);
      if (this.closed) return;
      this.checkVersion();
    }
    this.replacement = text;
    this.proposed = prefix + text + suffix;
    if (this.proposed === this.original) throw new Error("No changes found. Check the target and retry.");
    const cls = VerticalDiffHandler;
    cls.provider ??= vscode.workspace.registerTextDocumentContentProvider(cls.scheme, {
      provideTextDocumentContent(uri) { return cls.contents.get(uri.toString()); },
    });
    cls.contents.set(this.before.toString(), this.original);
    cls.contents.set(this.after.toString(), this.proposed);
    this.tabListener = vscode.window.tabGroups.onDidChangeTabs(event => {
      if (!this.closed && event.closed.some(tab => this.matches(tab))) this.options.onClose();
    });
    this.opening = true;
    try {
      await vscode.commands.executeCommand("vscode.diff", this.before, this.after,
        "Continue review - " + (this.options.createUri ?? this.document!.uri).path.split("/").pop(), { preview: false });
    } finally {
      this.opening = false;
      if (this.closed) {
        this.releaseContent();
        // VS Code can publish its tab list after the command resolves.
        // Match only the cancelled proposal's unique URI.
        for (let attempt = 0; attempt < 30; attempt++) {
          if (await this.closeTabs()) break;
          await new Promise(resolve => setTimeout(resolve, 50));
        }
      }
    }
    if (this.closed) return;
    this.checkVersion();
    this.ready = true;
    return { lines, content: this.proposed };
  }

  private releaseContent() {
    VerticalDiffHandler.contents.delete(this.before.toString());
    VerticalDiffHandler.contents.delete(this.after.toString());
  }

  async settle(accept: boolean) {
    if (this.closed || (accept && !this.ready)) return false;
    this.closed = true;
    this.tabListener?.dispose();
    try {
      this.stopProducer?.();
      if (accept) {
        this.checkVersion();
        if (!this.document) {
          const uri = this.options.createUri!;
          // Only the extension host's own filesystem. Exclusive creation
          // rejects existing files and symlinks even if they appeared during review.
          if (uri.scheme !== "file" || uri.authority || uri.query || uri.fragment) {
            throw new Error("The target must be a local workspace file on the extension host.");
          }
          const folder = vscode.workspace.getWorkspaceFolder(uri);
          if (!folder || !vscode.workspace.isTrusted) {
            throw new Error("The target must be inside a trusted workspace.");
          }
          const root = await realpath(folder.uri.fsPath);
          const parent = await realpath(hostPath.dirname(uri.fsPath)).catch(() => undefined);
          if (!parent) throw new Error("The target directory must already exist.");
          const relative = hostPath.relative(root, parent);
          if (relative === ".." || relative.startsWith(".." + hostPath.sep) || hostPath.isAbsolute(relative)) {
            throw new Error("The target directory resolves outside the workspace.");
          }
          this.checkVersion();
          try {
            await writeFile(hostPath.join(parent, hostPath.basename(uri.fsPath)), this.proposed!, { flag: "wx" });
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            throw new Error(code === "EEXIST" ? "The target already exists. Open it and retry." :
              "The target could not be created (" + (code ?? "unknown") + "). Check the destination.");
          }
          try {
            await vscode.window.showTextDocument(uri, { preview: false });
          } catch {
            void vscode.window.showWarningMessage("Continue created the file but could not display it.");
          }
          return true;
        }
        const editor = await vscode.window.showTextDocument(this.document, { preview: false });
        this.checkVersion();
        if (editor.document !== this.document) throw new Error("The target editor changed. Retry.");
        const wasDirty = this.document.isDirty;
        const written = await editor.edit(builder => builder.replace(this.range, this.replacement!));
        if (!written) throw new Error("VS Code refused the edit. Review the current file and retry.");
        // Do not save unrelated edits made before or concurrently with Accept.
        if (!wasDirty && this.document.getText() === this.proposed && this.document.isDirty) {
          if (!(await this.document.save())) throw new Error("Edit applied in memory. Save failed. Check the editor.");
        }
      }
      return true;
    } finally {
      if (!this.opening) {
        this.releaseContent();
        await this.closeTabs();
      }
    }
  }
}
