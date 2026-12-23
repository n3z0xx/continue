import type { DiffLine } from "core";
import * as vscode from "vscode";

export interface VerticalDiffHandlerOptions {
  input?: string;
  streamId?: string;
  toolCallId?: string;
  selectedApply?: boolean;
  onClose: () => void;
}

/** One read-only review. Only accept() may edit the source document. */
export class VerticalDiffHandler {
  static readonly scheme = "continue-review";
  private static serial = 0;
  private static contents = new Map<string, string>();
  private static provider?: vscode.Disposable;

  readonly document: vscode.TextDocument;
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
  stopProducer?: () => void;

  constructor(doc: vscode.TextDocument, range: vscode.Range, options: VerticalDiffHandlerOptions) {
    this.document = doc;
    this.version = doc.version;
    this.original = doc.getText();
    this.range = doc.validateRange(range);
    this.options = options;
    const id = Date.now() + "-" + ++VerticalDiffHandler.serial;
    const name = doc.uri.path.split("/").pop() || "source";
    const uri = (side: string) => vscode.Uri.from({
      scheme: VerticalDiffHandler.scheme, path: "/" + id + "/" + side + "/" + name,
    });
    this.before = uri("original");
    this.after = uri("proposed");
  }

  get streamId() { return this.options.streamId; }
  get isCancelled() { return this.closed; }
  get canAccept() { return this.ready && !this.closed; }

  owns(uri: string) {
    return uri === this.before.toString() || uri === this.after.toString();
  }

  private checkVersion() {
    if (this.document.isClosed || this.document.version !== this.version ||
        this.document.getText() !== this.original) {
      throw new Error("Document changed. Review the current text and retry.");
    }
  }

  private assertSelection(text: string, prefix: string, suffix: string, selected: string) {
    // Refuse repeated surrounding source even if the model reformatted it.
    const normalize = (s: string) => s.trim().replace(/\s+/g, " ");
    const lines = (s: string) => s.split(/\r?\n/).map(normalize).filter(Boolean);
    const inside = new Set(lines(selected));
    const outside = new Set([...lines(prefix), ...lines(suffix)]
      .filter(s => !inside.has(s) && /[\w$]/.test(s) && s.length >= 5));
    const added = lines(text);
    const left = normalize(prefix);
    const right = normalize(suffix);
    const body = normalize(text);
    if ((left && body.startsWith(left) && !normalize(selected).startsWith(left)) ||
        (right && body.endsWith(right) && !normalize(selected).endsWith(right)) ||
        added.some(line => outside.has(line)) ||
        added.length > Math.max(12, lines(selected).length * 4)) {
      throw new Error("Reply exceeds selection. Retry Apply without a selection or request only the replacement.");
    }
  }

  private matches(tab: vscode.Tab) {
    const input = tab.input;
    return input instanceof vscode.TabInputTextDiff && input.modified.toString() === this.after.toString();
  }

  private async closeTabs() {
    const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs.filter(tab => this.matches(tab)));
    if (tabs.length) await vscode.window.tabGroups.close(tabs, true);
  }

  async run(stream: AsyncGenerator<DiffLine>, direct?: string) {
    const lines: DiffLine[] = [];
    for await (const line of stream) {
      if (this.closed) return;
      lines.push(line);
    }
    if (this.closed) return;
    this.checkVersion();
    const prefix = this.original.slice(0, this.document.offsetAt(this.range.start));
    const suffix = this.original.slice(this.document.offsetAt(this.range.end));
    const selected = this.document.getText(this.range);
    let text = direct ?? lines.filter(l => l.type !== "old").map(l => l.line).join("\n");
    if (!text.trim() || !text.replace(/^\s*\x60\x60\x60[^\n]*$/gm, "").trim()) {
      throw new Error("No source code returned. No deletion proposed. Retry with a code response.");
    }
    if (this.options.selectedApply) this.assertSelection(text, prefix, suffix, selected);
    const eol = this.document.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
    text = text.replace(/\r?\n/g, eol);
    if (direct === undefined) {
      if (selected.endsWith("\n") && !text.endsWith("\n")) text += eol;
      if (!selected.endsWith("\n") && suffix.startsWith(eol) && text.endsWith(eol)) {
        text = text.slice(0, -eol.length);
      }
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
    await vscode.commands.executeCommand("vscode.diff", this.before, this.after,
      "Continue review - " + this.document.uri.path.split("/").pop(), { preview: false });
    if (this.closed) {
      await this.closeTabs();
      return;
    }
    this.checkVersion();
    this.ready = true;
    return { lines, content: this.proposed };
  }

  async settle(accept: boolean) {
    if (this.closed || (accept && !this.ready)) return false;
    this.closed = true;
    this.tabListener?.dispose();
    try {
      this.stopProducer?.();
      if (accept) {
        this.checkVersion();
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
      VerticalDiffHandler.contents.delete(this.before.toString());
      VerticalDiffHandler.contents.delete(this.after.toString());
      await this.closeTabs();
    }
  }
}
