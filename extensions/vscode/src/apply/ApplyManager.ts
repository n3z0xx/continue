import type { ConfigHandler } from "core/config/ConfigHandler";
import { applyCodeBlock } from "core/edit/lazy/applyCodeBlock";
import { getUriPathBasename } from "core/util/uri";
import * as vscode from "vscode";
import type { ApplyToFilePayload } from "core";
import { ApplyAbortManager } from "core/edit/applyAbortManager";
import type { VerticalDiffManager } from "../diff/vertical/manager";
import type { VsCodeIde } from "../VsCodeIde";
import type { VsCodeWebviewProtocol } from "../webviewProtocol";

export class ApplyManager {
  constructor(
    private readonly ide: VsCodeIde,
    private readonly webviewProtocol: VsCodeWebviewProtocol,
    private readonly verticalDiffManager: VerticalDiffManager,
    private readonly configHandler: ConfigHandler,
  ) {}

  async applyToFile({ streamId, filepath, text, toolCallId, isSearchAndReplace }: ApplyToFilePayload) {
    const manager = this.verticalDiffManager;
    try {
      if (!text.trim()) throw new Error("No source code in the suggestion.");
      let editor = vscode.window.activeTextEditor;
      const requested = filepath ? vscode.Uri.parse(filepath) : editor?.document.uri;
      if (!requested || requested.scheme === "continue-review") throw new Error("Open a source file to apply changes.");
      const file = requested.toString();
      if (manager.getHandlerForFile(file)) throw new Error("Another Continue preview is still open for this file.");
      if (editor?.document.uri.toString() !== file) {
        if (await this.ide.fileExists(file)) {
          await this.ide.openFile(file);
          editor = vscode.window.activeTextEditor;
          if (!editor || editor.document.uri.toString() !== file) throw new Error("The target file could not be opened.");
        } else {
          // No placeholder file on disk before approval.
          if (requested.scheme !== "file") throw new Error("Open a source file to apply changes.");
          const doc = await vscode.workspace.openTextDocument(requested.with({ scheme: "untitled" }));
          if (doc.isDirty || doc.getText()) throw new Error("Document changed. Review the existing draft.");
          editor = await vscode.window.showTextDocument(doc, { preview: false });
        }
      }
      const doc = editor.document;
      const version = doc.version;
      const originalFileContent = doc.getText();
      const selection = editor.selection;
      const checkTarget = () => {
        if (doc.isClosed || doc.version !== version || vscode.window.activeTextEditor?.document !== doc) {
          throw new Error("Document changed or editor switched. Retry Apply.");
        }
      };
      await this.webviewProtocol.request("updateApplyState", {
        streamId, filepath: file, status: "streaming", fileContent: text, originalFileContent, toolCallId,
      });
      checkTarget();
      if (isSearchAndReplace || !originalFileContent.trim()) {
        await manager.reviewFile(editor, streamId, toolCallId, undefined, text, file);
        return;
      }
      const { config } = await this.configHandler.loadConfig();
      const llm = config?.selectedModelByRole.apply ?? config?.selectedModelByRole.chat;
      if (!llm) throw new Error("No model configured for Apply or Chat.");
      checkTarget();
      // Only a whole-file request may take the deterministic whole-file path.
      if (selection.isEmpty) {
        const controller = ApplyAbortManager.getInstance().get(file);
        const plan = await applyCodeBlock(originalFileContent, text,
          getUriPathBasename(file), llm, controller);
        checkTarget();
        if (plan.isInstantApply) {
          await manager.reviewFile(editor, streamId, toolCallId, plan.diffLinesGenerator);
          return;
        }
      }
      await manager.streamEdit({
        input: "Apply the proposed code change.", llm, streamId, newCode: text, toolCallId,
        range: selection.isEmpty ? new vscode.Range(0, 0, doc.lineCount, 0) : selection,
        rulesToInclude: undefined, isApply: true,
      });
    } catch (error) {
      await manager.reportFailure(streamId, error, filepath, toolCallId);
    }
  }
}
