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
    let ticket: ReturnType<VerticalDiffManager["reserve"]> | undefined;
    try {
      if (!text.trim()) throw new Error("No source code in the suggestion.");
      let editor = vscode.window.activeTextEditor;
      const requested = filepath ? vscode.Uri.parse(filepath) : editor?.document.uri;
      if (!requested || requested.scheme === "continue-review") throw new Error("Open a source file to apply changes.");
      const file = requested.toString();
      ticket = manager.reserve(file, streamId, toolCallId);
      if (editor?.document.uri.toString() !== file) {
        const exists = await this.ide.fileExists(file);
        if (ticket.cancelled) return;
        if (exists) {
          await this.ide.openFile(file);
          if (ticket.cancelled) return;
          editor = vscode.window.activeTextEditor;
          if (!editor || editor.document.uri.toString() !== file) throw new Error("The target file could not be opened.");
        } else {
          if (requested.scheme !== "file" || requested.authority || requested.query || requested.fragment)
            throw new Error("The target must be a local workspace file on the extension host.");
          await this.webviewProtocol.request("updateApplyState", {
            streamId, filepath: file, status: "streaming", fileContent: text, originalFileContent: "", toolCallId,
          });
          if (!ticket.cancelled) await manager.reviewNewFile(requested, text, streamId, toolCallId);
          return;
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
      if (ticket.cancelled) return;
      checkTarget();
      if (isSearchAndReplace || !originalFileContent.trim()) {
        await manager.reviewFile(editor, streamId, toolCallId, undefined, text, file);
        return;
      }
      const { config } = await this.configHandler.loadConfig();
      const llm = config?.selectedModelByRole.apply ?? config?.selectedModelByRole.chat;
      if (!llm) throw new Error("No model configured for Apply or Chat.");
      if (ticket.cancelled) return;
      checkTarget();
      // Only a whole-file request may take the deterministic whole-file path.
      if (selection.isEmpty) {
        const controller = ApplyAbortManager.getInstance().get(file);
        const plan = await applyCodeBlock(originalFileContent, text,
          getUriPathBasename(file), llm, controller);
        if (ticket.cancelled) return;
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
      if (!ticket?.cancelled) await manager.reportFailure(streamId, error, filepath, toolCallId);
    } finally {
      ticket?.release();
    }
  }
}
