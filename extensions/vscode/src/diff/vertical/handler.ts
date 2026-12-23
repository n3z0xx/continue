import { myersDiff } from "core/diff/myers";
import * as URI from "uri-js";
import * as vscode from "vscode";

import {
  AddedLineDecorationManager,
  RemovedLineDecorationManager,
  belowIndexDecorationType,
  indexDecorationType,
} from "./decorations";

import type { ApplyState, DiffLine } from "core";
import type { VerticalDiffCodeLens } from "./manager";
import { getFirstChangedLine } from "./util";

export interface VerticalDiffHandlerOptions {
  input?: string;
  instant?: boolean;
  onStatusUpdate: (
    status?: ApplyState["status"],
    numDiffs?: ApplyState["numDiffs"],
    fileContent?: ApplyState["fileContent"],
  ) => void;
  streamId?: string;
}

export class VerticalDiffHandler implements vscode.Disposable {
  public streamId?: string;
  disposables: vscode.Disposable[] = [];
  private currentLineIndex: number;
  private cancelled = false;
  private closing?: Promise<void>;
  private previewWrite?: Promise<boolean>;
  private originalDocument: vscode.TextDocument;
  private originalVersion: number;
  private rollback?: { version: number; text: string };
  public stopProducer?: () => void;
  private removedLineDecorations: RemovedLineDecorationManager;
  private addedLineDecorations: AddedLineDecorationManager;

  constructor(
    private startLine: number,
    private endLine: number,
    private editor: vscode.TextEditor,
    private readonly editorToVerticalDiffCodeLens: Map<
      string,
      VerticalDiffCodeLens[]
    >,
    private readonly clearForFileUri: (
      fileUri: string | undefined,
      accept: boolean,
    ) => Promise<void>,
    private readonly refreshCodeLens: () => void,
    public options: VerticalDiffHandlerOptions,
  ) {
    this.originalDocument = editor.document;
    this.originalVersion = editor.document.version;
    this.currentLineIndex = startLine;
    this.streamId = options.streamId;

    this.removedLineDecorations = new RemovedLineDecorationManager(this.editor);
    this.addedLineDecorations = new AddedLineDecorationManager(this.editor);

    const disposable = vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (!editor) {
        return;
      }
      // When we switch away and back to this editor, need to re-draw decorations
      if (URI.equal(editor.document.uri.toString(), this.fileUri)) {
        this.editor = editor;
        this.removedLineDecorations.applyToNewEditor(editor);
        this.addedLineDecorations.applyToNewEditor(editor);
        this.updateIndexLineDecorations();
        this.refreshCodeLens();
      }
    });
    this.disposables.push(disposable);
  }

  /**  ensures the current target file is open and focused before performing edits*/
  private async ensureCurrentFileIsFocused() {
    const targetUri = this.editor.document.uri;
    const active = vscode.window.activeTextEditor;
    if (
      active &&
      URI.equal(active.document.uri.toString(), targetUri.toString())
    ) {
      this.editor = active;
      return;
    }

    const visible = vscode.window.visibleTextEditors.find((foundEditor) =>
      URI.equal(foundEditor.document.uri.toString(), targetUri.toString()),
    );
    if (visible) {
      await vscode.window.showTextDocument(visible.document, {
        preview: false,
        preserveFocus: false,
        viewColumn: visible.viewColumn,
      });
      this.editor = vscode.window.activeTextEditor ?? visible;
      return;
    }

    const doc = await vscode.workspace.openTextDocument(targetUri);
    const editor = await vscode.window.showTextDocument(doc, {
      preview: false,
      preserveFocus: false,
    });
    this.editor = editor;
  }

  public get range(): vscode.Range {
    const startLine = Math.min(this.startLine, this.endLine);
    const endLine = Math.max(this.startLine, this.endLine);
    return new vscode.Range(startLine, 0, endLine, Number.MAX_SAFE_INTEGER);
  }

  get isCancelled() {
    return this.cancelled;
  }

  private get fileUri() {
    return this.editor.document.uri.toString();
  }

  clear(accept: boolean) {
    if (this.closing) return this.closing;
    this.cancelled = true;
    this.stopProducer?.();
    this.closing = this.finishClear(accept);
    return this.closing;
  }

  private async finishClear(accept: boolean) {
    // A submitted editor edit cannot be cancelled. Let it finish before rollback.
    if (this.previewWrite) await this.previewWrite.catch(() => false);
    vscode.commands.executeCommand(
      "setContext",
      "continue.streamingDiff",
      false,
    );

    if (this.rollback) await this.ensureCurrentFileIsFocused();
    const removedRanges = this.removedLineDecorations.ranges;
    if (!accept && this.rollback && this.editor.document === this.originalDocument &&
        this.editor.document.version === this.rollback.version) {
      // Restore the exact pre-preview buffer, including unsaved edits and EOLs.
      const original = this.rollback.text;
      const restored = await this.editor.edit((builder) => {
        builder.replace(new vscode.Range(0, 0, this.editor.document.lineCount, 0), original);
      });
      if (!restored) throw new Error("Could not roll back the Continue preview.");
    } else if (accept && removedRanges.length) {
      // Accept all: delete all the red ranges and clear green decorations
      await this.deleteRangeLines(removedRanges.map((r) => r.range));
    } else if (!accept && (removedRanges.length || this.addedLineDecorations.ranges.length)) {
      await this.unifiedRejectAll();
    }

    this.clearDecorations();

    this.options.onStatusUpdate(
      "closed",
      this.editorToVerticalDiffCodeLens.get(this.fileUri)?.length ?? 0,
      this.editor.document.getText(),
    );

    this.refreshCodeLens();
    this.dispose();
  }

  dispose() {
    this.disposables.forEach((disposable) => disposable.dispose());
  }

  async run(diffLineGenerator: AsyncGenerator<DiffLine>) {
    const diffLines: DiffLine[] = [];

    try {
      // As an indicator of loading
      this.updateIndexLineDecorations();

      for await (const diffLine of diffLineGenerator) {
        if (this.isCancelled) {
          return;
        }
        // Buffer the preview. Streaming must never modify the live document.
        diffLines.push(diffLine);
      }

      if (this.isCancelled) return;
      const myersDiffs = await this.reapplyWithMyersDiff(diffLines);
      if (this.isCancelled) return;

      if (!this.hasDiffForCurrentFile()) {
        await this.clearForFileUri(this.fileUri, false);
        void vscode.window.showInformationMessage(
          "Continue found no changes. For a snippet, select the original function and retry Apply.",
        );
        return;
      }

      // Scroll to the first diff
      const scrollToLine =
        getFirstChangedLine(myersDiffs, this.startLine) ?? this.startLine;
      const range = new vscode.Range(scrollToLine, 0, scrollToLine, 0);
      this.editor.revealRange(range, vscode.TextEditorRevealType.Default);

      this.options.onStatusUpdate(
        "done",
        this.editorToVerticalDiffCodeLens.get(this.fileUri)?.length ?? 0,
        this.editor.document.getText(),
      );

    } catch (e) {
      if (this.isCancelled) return;
      await this.clearForFileUri(this.fileUri, false);
      throw e;
    }
    return diffLines;
  }

  async acceptRejectBlock(
    accept: boolean,
    startLine: number,
    numGreen: number,
    numRed: number,
    skipStatusUpdate?: boolean,
  ) {
    if (numGreen > 0) {
      // Delete the editor decoration
      this.addedLineDecorations.deleteRangeStartingAt(startLine + numRed);
      if (!accept) {
        // Delete the actual lines
        await this.deleteLinesAt(startLine + numRed, numGreen);
      }
    }

    if (numRed > 0) {
      const deleted =
        this.removedLineDecorations.deleteRangesStartingAt(startLine);

      await this.deleteLinesAt(startLine, numRed);
      if (deleted && !accept) {
        await this.insertTextAboveLine(
          startLine,
          deleted.map((r) => r.line).join("\n"),
        );
      }
    }

    // Shift everything below upward
    const offset = -(accept ? numRed : numGreen);

    this.removedLineDecorations.shiftDownAfterLine(startLine, offset);
    this.addedLineDecorations.shiftDownAfterLine(startLine, offset);

    // Shift the codelens objects
    this.shiftCodeLensObjects(startLine, offset);

    if (!skipStatusUpdate) {
      const numDiffs =
        this.editorToVerticalDiffCodeLens.get(this.fileUri)?.length ?? 0;

      const status = numDiffs === 0 ? "closed" : undefined;

      this.options.onStatusUpdate(
        status,
        numDiffs,
        this.editor.document.getText(),
      );
    }
  }

  public updateLineDelta(
    fileUri: string,
    startLine: number,
    lineDelta: number,
  ) {
    // Retrieve the diff blocks for the given file
    const blocks = this.editorToVerticalDiffCodeLens.get(fileUri);
    if (!blocks) {
      return;
    }

    // Update decorations
    this.removedLineDecorations.shiftDownAfterLine(startLine, lineDelta);
    this.addedLineDecorations.shiftDownAfterLine(startLine, lineDelta);

    // Update code lens
    this.shiftCodeLensObjects(startLine, lineDelta);
  }

  public hasDiffForCurrentFile(): boolean {
    const diffBlocks = this.editorToVerticalDiffCodeLens.get(this.fileUri);
    return diffBlocks !== undefined && diffBlocks.length > 0;
  }

  clearDecorations() {
    this.removedLineDecorations.clear();
    this.addedLineDecorations.clear();
    this.clearIndexLineDecorations();
    this.editorToVerticalDiffCodeLens.delete(this.fileUri);
    this.refreshCodeLens();
  }

  // Render the complete preview in one editor operation.
  async reapplyWithMyersDiff(diffLines: DiffLine[]) {
    if (this.isCancelled) return [];
    await this.ensureCurrentFileIsFocused();
    if (this.isCancelled) return [];
    if (this.editor.document !== this.originalDocument ||
        this.editor.document.version !== this.originalVersion) {
      throw new Error("Document changed during generation. Retry on the current text.");
    }
    this.clearDecorations();

    // Then, get our old/new file content based on the original lines
    // We need the input to be "newline terminated" rather than
    // newline separated, because myersDiff() would consider
    // ["A"] => "A" and ["A", ""] => "A\n" to be the same single line.
    // "A\n" and "A\n\n" are unambiguous.
    const oldContentWithoutTrailingNewline = diffLines
      .filter((line) => line.type === "same" || line.type === "old")
      .map((line) => line.line)
      .join("\n");

    const oldFileContent = oldContentWithoutTrailingNewline + "\n";

    const newFileContent =
      diffLines
        .filter((line) => line.type === "same" || line.type === "new")
        .map((line) => line.line)
        .join("\n") + "\n";

    const myersDiffs = myersDiff(oldFileContent, newFileContent);

    // Preserve the trailing newline behavior by checking the original document content
    const originalDocumentContent = this.editor.document.getText(this.range);
    const originalContentEndsWithNewline =
      originalDocumentContent.endsWith("\n");

    // Add trailing newline only if the original file had one to prevent line count discrepancies
    const preview = myersDiffs
        .map((diff) => (diff.type === "old" ? "" : diff.line))
        .join("\n");
    const replaceContent =
      originalContentEndsWithNewline && !preview.endsWith("\n") ? preview + "\n" : preview;

    if (!myersDiffs.some((line) => line.type !== "same")) return myersDiffs;
    const original = this.editor.document.getText();
    this.previewWrite = Promise.resolve(this.editor.edit((builder) => {
      builder.replace(this.range, replaceContent);
    })).then((written) => {
      if (written) this.rollback = { version: this.originalVersion + 1, text: original };
      return written;
    });
    if (!(await this.previewWrite)) throw new Error("VS Code declined the Continue preview.");

    // Lastly, we apply decorations
    let numRed = 0;
    let numGreen = 0;

    const codeLensBlocks: VerticalDiffCodeLens[] = [];

    myersDiffs.forEach((diff, index) => {
      if (diff.type === "old") {
        this.removedLineDecorations.addLine(this.startLine + index, diff.line);
        numRed++;
      } else if (diff.type === "new") {
        this.addedLineDecorations.addLine(this.startLine + index);
        numGreen++;
      } else if (diff.type === "same" && (numRed > 0 || numGreen > 0)) {
        codeLensBlocks.push({
          numRed,
          numGreen,
          start: this.startLine + index - numRed - numGreen,
        });
        numRed = 0;
        numGreen = 0;
      }
    });

    if (numRed > 0 || numGreen > 0) {
      codeLensBlocks.push({
        numGreen,
        numRed,
        start: this.startLine + myersDiffs.length - numRed - numGreen,
      });
    }

    this.editorToVerticalDiffCodeLens.set(this.fileUri, codeLensBlocks);
    this.refreshCodeLens();

    return myersDiffs;
  }

  private async insertTextAboveLine(index: number, text: string) {
    await this.ensureCurrentFileIsFocused();
    await this.editor.edit(
      (editBuilder) => {
        const lineCount = this.editor.document.lineCount;
        if (index >= lineCount) {
          // Append to end of file
          editBuilder.insert(
            new vscode.Position(
              lineCount,
              this.editor.document.lineAt(lineCount - 1).text.length,
            ),
            `\n${text}`,
          );
        } else {
          editBuilder.insert(new vscode.Position(index, 0), `${text}\n`);
        }
      },
      { undoStopAfter: false, undoStopBefore: false },
    );
  }

  private async deleteLinesAt(index: number, numLines = 1) {
    const startLine = new vscode.Position(index, 0);
    await this.ensureCurrentFileIsFocused();
    await this.editor.edit(
      (editBuilder) => {
        editBuilder.delete(
          new vscode.Range(startLine, startLine.translate(numLines)),
        );
      },
      { undoStopAfter: false, undoStopBefore: false },
    );
  }

  private async deleteRangeLines(ranges: vscode.Range[]) {
    await this.ensureCurrentFileIsFocused();
    await this.editor.edit(
      (editBuilder) => {
        for (const range of ranges) {
          editBuilder.delete(
            new vscode.Range(
              range.start,
              new vscode.Position(range.end.line + 1, 0),
            ),
          );
        }
      },
      { undoStopAfter: false, undoStopBefore: false },
    );
  }

  private updateIndexLineDecorations() {
    if (this.options.instant) {
      // We don't show progress on instant apply
      return;
    }

    // Highlight the line at the currentLineIndex
    // And lightly highlight all lines between that and endLine
    if (this.currentLineIndex >= this.endLine) {
      this.editor.setDecorations(indexDecorationType, []);
      this.editor.setDecorations(belowIndexDecorationType, []);
    } else {
      const start = new vscode.Position(this.currentLineIndex, 0);
      this.editor.setDecorations(indexDecorationType, [
        new vscode.Range(
          start,
          new vscode.Position(start.line, Number.MAX_SAFE_INTEGER),
        ),
      ]);
      const end = new vscode.Position(this.endLine, 0);
      this.editor.setDecorations(belowIndexDecorationType, [
        new vscode.Range(start.translate(1), end),
      ]);
    }
  }

  private clearIndexLineDecorations() {
    this.editor.setDecorations(belowIndexDecorationType, []);
    this.editor.setDecorations(indexDecorationType, []);
  }

  private shiftCodeLensObjects(startLine: number, offset: number) {
    // Shift the codelens objects
    const blocks =
      this.editorToVerticalDiffCodeLens
        .get(this.fileUri)
        ?.filter((x) => x.start !== startLine)
        .map((x) => {
          if (x.start > startLine) {
            return { ...x, start: x.start + offset };
          }
          return x;
        }) || [];
    this.editorToVerticalDiffCodeLens.set(this.fileUri, blocks);

    this.refreshCodeLens();
  }

  /**
   * Rejects all diffs in a single edit operation.
   */
  private async unifiedRejectAll() {
    await this.ensureCurrentFileIsFocused();

    const removedRanges = this.removedLineDecorations.ranges;
    const addedRanges = this.addedLineDecorations.ranges;

    interface LineOperation {
      type: "removed" | "added";
      line?: string; // Only for removed lines
      range: vscode.Range;
    }

    const operations: LineOperation[] = [];
    for (const r of removedRanges) {
      operations.push({
        type: "removed",
        line: r.line,
        range: r.range,
      });
    }
    for (const range of addedRanges) {
      operations.push({
        type: "added",
        range,
      });
    }

    operations.sort((a, b) => b.range.start.line - a.range.start.line);

    const document = this.editor.document;
    const lines = document.getText().split("\n");

    for (const op of operations) {
      const lineNum = op.range.start.line;

      if (op.type === "removed") {
        // Replace the placeholder line with the original content
        lines[lineNum] = op.line!;
      } else if (op.type === "added") {
        // Delete the added lines
        const startLine = op.range.start.line;
        const endLine = op.range.end.line;
        const numLinesToDelete = endLine - startLine + 1;
        lines.splice(startLine, numLinesToDelete);
      }
    }

    const finalContent = lines.join("\n");

    const restored = await this.editor.edit(
      (editBuilder) => {
        const fullRange = new vscode.Range(0, 0, document.lineCount, 0);
        editBuilder.replace(fullRange, finalContent);
      },
      { undoStopAfter: false, undoStopBefore: false },
    );
    if (!restored) throw new Error("Could not roll back the Continue preview.");
  }
}
