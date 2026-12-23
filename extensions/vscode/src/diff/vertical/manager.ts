import { ChatMessage, DiffLine, IDE, ILLM, RuleWithSource } from "core";
import { streamDiffLines } from "core/edit/streamDiffLines";
import { pruneLinesFromBottom, pruneLinesFromTop } from "core/llm/countTokens";
import { getMarkdownLanguageTagForFile } from "core/util";
import * as vscode from "vscode";

import EditDecorationManager from "../../quickEdit/EditDecorationManager";
import { VsCodeWebviewProtocol } from "../../webviewProtocol";

import { ApplyAbortManager } from "core/edit/applyAbortManager";
import { EDIT_MODE_STREAM_ID } from "core/edit/constants";
import { stripImages } from "core/util/messageContent";
import { getLastNPathParts } from "core/util/uri";
import { editOutcomeTracker } from "../../extension/EditOutcomeTracker";
import { VerticalDiffHandler, VerticalDiffHandlerOptions } from "./handler";

export interface VerticalDiffCodeLens {
  start: number;
  numRed: number;
  numGreen: number;
}

export class VerticalDiffManager {
  public refreshCodeLens: () => void = () => {};

  private fileUriToHandler: Map<string, VerticalDiffHandler> = new Map();
  fileUriToCodeLens: Map<string, VerticalDiffCodeLens[]> = new Map();


  logDiffs: DiffLine[] | undefined;

  constructor(
    private readonly webviewProtocol: VsCodeWebviewProtocol,
    private readonly editDecorationManager: EditDecorationManager,
    private readonly ide: IDE,
  ) {}

  getHandlerForFile(fileUri: string) {
    return this.fileUriToHandler.get(fileUri);
  }

  getStreamIdForFile(fileUri: string) {
    return this.getHandlerForFile(fileUri)?.streamId;
  }

  // A ticket exists before config and model lookup. Object identity prevents
  // a delayed continuation from stealing a later request for the same file.
  private pending = new Map<string, { streamId: string; toolCallId?: string; cancelled: boolean }>();

  reserve(file: string, streamId: string, toolCallId?: string) {
    if (this.pending.has(file) || this.fileUriToHandler.has(file)) {
      throw new Error("Another Continue preview is still open for this file.");
    }
    const ticket = { streamId, toolCallId, cancelled: false };
    this.pending.set(file, ticket);
    this.context();
    return {
      get cancelled() { return ticket.cancelled; },
      release: () => {
        if (this.pending.get(file) === ticket) {
          this.pending.delete(file);
          this.context();
        }
      },
    };
  }

  resolveReview(target?: string | vscode.Uri, streamId?: string, reject = false) {
    const active = vscode.window.activeTextEditor;
    const input = vscode.window.tabGroups.activeTabGroup?.activeTab?.input;
    const tabUri = input instanceof vscode.TabInputTextDiff ? input.modified :
      input instanceof vscode.TabInputText ? input.uri : undefined;
    const uri = target?.toString() ?? active?.document.uri.toString() ?? tabUri?.toString();
    const matches = (id?: string) => typeof streamId !== "string" || !streamId || id === streamId;
    for (const [file, handler] of this.fileUriToHandler) {
      if (!matches(handler.streamId)) continue;
      if (uri && (uri === file || uri === handler.document?.uri.fsPath || handler.owns(uri) ||
          uri === handler.document?.uri.toString())) return file;
    }
    if (!reject) return;
    if (uri && this.pending.has(uri) && matches(this.pending.get(uri)?.streamId)) return uri;
    // During a diff transition the window can temporarily have no editor.
    // Only an unambiguous in-flight request may be cancelled in this gap.
    if (uri || target || this.pending.size + this.fileUriToHandler.size !== 1) return;
    const candidates = new Set<string>();
    for (const [file, handler] of this.fileUriToHandler) {
      if (!handler.canAccept && !handler.isCancelled && matches(handler.streamId)) candidates.add(file);
    }
    for (const [file, ticket] of this.pending) {
      if (matches(ticket.streamId)) candidates.add(file);
    }
    if (candidates.size === 1) return [...candidates][0];
  }

  async submitInline(file: string, generate: (cancelled: () => boolean) => Promise<string | undefined>) {
    const ticket = this.reserve(file, EDIT_MODE_STREAM_ID);
    const doc = vscode.window.activeTextEditor?.document;
    const version = doc?.version;
    try {
      return await generate(() => {
        if (ticket.cancelled) return true;
        if (!doc || doc.uri.toString() !== file || doc.version !== version ||
            doc !== vscode.window.activeTextEditor?.document) {
          throw new Error("Document changed during edit startup. Retry.");
        }
        return false;
      });
    } catch (error) {
      if (!ticket.cancelled) await this.reportFailure(EDIT_MODE_STREAM_ID, error, file);
      return undefined;
    } finally {
      ticket.release();
    }
  }

  private context() {
    const handlers = [...this.fileUriToHandler.values()];
    void vscode.commands.executeCommand("setContext", "continue.diffVisible", handlers.length > 0 || this.pending.size > 0);
    void vscode.commands.executeCommand("setContext", "continue.streamingDiff",
      this.pending.size > 0 || handlers.some(handler => !handler.canAccept && !handler.isCancelled));
  }

  private message(error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    if (/token limit|context length|context window/i.test(message))
      return "Token limit reached. Reduce the edit or increase the model output budget.";
    const failure = error as { status?: number; statusCode?: number; response?: { status?: number } };
    const status = failure?.status ?? failure?.statusCode ?? failure?.response?.status ??
      message.match(/(?:^|HTTP(?:\/\d(?:\.\d)?)?\s+|status(?: code)?[: ]+)([45]\d\d)\b/i)?.[1];
    if (/^[45]\d\d$/.test(String(status)))
      return "Inference server returned HTTP " + status + ". Check the request and server logs, then retry.";
    if (/premature|abort|timeout|socket|network|fetch failed|ECONN/i.test(message))
      return "Stream interrupted. Check the inference server and retry.";
    if (/^(No source|No changes|Reply exceeds|Document changed|VS Code refused|Edit applied|The target|Another Continue|Open a source|No model|Config not)/.test(message))
      return message;
    console.error("Continue review failed", error);
    return "Could not generate the review. Check Continue logs and retry.";
  }

  async reportFailure(streamId: string | undefined, error: unknown, filepath?: string, toolCallId?: string) {
    const applyError = this.message(error);
    void vscode.window.showErrorMessage("Continue: " + applyError);
    if (streamId) await this.webviewProtocol.request("updateApplyState",
      { streamId, filepath, status: "closed", numDiffs: 0, applyError, toolCallId });
  }

  async clearForfileUri(fileUri: string, accept: boolean, failure?: unknown) {
    const handler = this.fileUriToHandler.get(fileUri);
    if (!handler && !accept) {
      const ticket = this.pending.get(fileUri);
      if (ticket) {
        ticket.cancelled = true;
        this.pending.delete(fileUri);
        this.context();
        await this.webviewProtocol.request("updateApplyState", {
          status: "closed", numDiffs: 0, streamId: ticket.streamId, filepath: fileUri,
          toolCallId: ticket.toolCallId, applyError: ticket.toolCallId ? "Edit rejected." : undefined,
        });
      }
      return false;
    }
    if (!handler || handler.isCancelled || (accept && !handler.canAccept)) return false;
    const { streamId, toolCallId } = handler.options;
    try {
      await handler.settle(accept);
    } catch (error) {
      failure = error;
    } finally {
      this.fileUriToHandler.delete(fileUri);
      this.context();
    }
    if (failure) {
      await this.reportFailure(streamId, failure, fileUri, toolCallId);
      return false;
    }
    if (streamId) await this.webviewProtocol.request("updateApplyState", {
      streamId, filepath: fileUri, toolCallId, status: "closed", numDiffs: 0,
      fileContent: accept || handler.document ? handler.content : "",
      applyError: !accept && toolCallId ? "Edit rejected." : undefined,
    });
    return true;
  }

  // Old block shortcuts must never accept an entire review implicitly.
  acceptRejectVerticalDiffBlock(_accept: boolean, _fileUri?: string, _index?: number) {
    if (this.fileUriToHandler.size) void vscode.window.showInformationMessage(
      "Use Accept Diff or Reject Diff in the Continue review tab for the complete proposal.");
  }

  private async review(
    editor: vscode.TextEditor | undefined, range: vscode.Range, stream: AsyncGenerator<DiffLine>,
    options: Omit<VerticalDiffHandlerOptions, "onClose">, direct?: string,
    controller?: AbortController, target?: string,
  ) {
    const file = target ?? editor!.document.uri.toString();
    if (editor?.document.uri.scheme === VerticalDiffHandler.scheme)
      throw new Error("Open a source file before applying changes.");
    if (this.fileUriToHandler.has(file))
      throw new Error("Another Continue preview is still open for this file.");
    const onClose = () => {
      if (this.fileUriToHandler.get(file) === handler) void this.clearForfileUri(file, false);
    };
    const handler = new VerticalDiffHandler(editor?.document, range, { ...options, onClose });
    this.pending.delete(file);
    this.fileUriToHandler.set(file, handler);
    this.context();
    this.editDecorationManager.clear();
    if (controller) {
      handler.stopProducer = () => ApplyAbortManager.getInstance().abort(file);
      controller.signal.addEventListener("abort", onClose, { once: true });
    }
    try {
      if (controller?.signal.aborted) {
        await this.clearForfileUri(file, false);
        return;
      }
      const result = await handler.run(stream, direct);
      if (!result || handler.isCancelled) return;
      this.logDiffs = result.lines;
      this.context();
      if (options.streamId) await this.webviewProtocol.request("updateApplyState", {
        streamId: options.streamId, filepath: file, status: "done", numDiffs: 1,
        fileContent: result.content, toolCallId: options.toolCallId,
      });
      return result.content;
    } catch (error) {
      if (!handler.isCancelled) await this.clearForfileUri(file, false, error);
    } finally {
      controller?.signal.removeEventListener("abort", onClose);
    }
  }

  async reviewNewFile(uri: vscode.Uri, text: string, streamId: string, toolCallId?: string) {
    return this.review(undefined, new vscode.Range(0, 0, 0, 0), (async function* () {})(),
      { streamId, toolCallId, createUri: uri }, text, undefined, uri.toString());
  }

  async reviewFile(editor: vscode.TextEditor, streamId: string, toolCallId: string | undefined,
    stream?: AsyncGenerator<DiffLine>, direct?: string, target?: string) {
    const doc = editor.document;
    return this.review(editor, new vscode.Range(0, 0, doc.lineCount, 0),
      stream ?? (async function* () {})(), { streamId, toolCallId }, direct, undefined, target);
  }

  async streamEdit({
    input, llm, streamId, range, newCode, toolCallId, rulesToInclude, isApply,
  }: {
    input: string; llm: ILLM; streamId?: string; quickEdit?: string; range?: vscode.Range;
    newCode?: string; toolCallId?: string; rulesToInclude: undefined | RuleWithSource[]; isApply: boolean;
  }): Promise<string | undefined> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.uri.scheme === VerticalDiffHandler.scheme) {
      await this.reportFailure(streamId, new Error("Open a source file before editing."));
      return;
    }
    const doc = editor.document;
    const file = doc.uri.toString();
    if (this.fileUriToHandler.has(file)) {
      void vscode.window.showWarningMessage("Finish the current Continue review first.");
      return;
    }
    const requested = range ?? editor.selection;
    const target = doc.validateRange(isApply ? requested :
      new vscode.Range(requested.start.line, 0,
        requested.end.line > requested.start.line && requested.end.character === 0 ?
          requested.end.line - 1 : requested.end.line, Number.MAX_SAFE_INTEGER));
    const highlighted = doc.getText(target);
    const original = doc.getText();
    const prefix = pruneLinesFromTop(original.slice(0, doc.offsetAt(target.start)), llm.contextLength / 4, llm.model);
    const suffix = pruneLinesFromBottom(original.slice(doc.offsetAt(target.end)), llm.contextLength / 4, llm.model);
    const selectedApply = isApply && highlighted !== original;
    let override: ChatMessage[] | undefined;
    if (selectedApply) {
      override = [{ role: "user", content: [
        "Modify only the selected source. Return ONLY the replacement for this selection.",
        "Preserve indentation. No markdown, explanations, imports or neighboring code outside the selection.",
        "ORIGINAL CODE", highlighted, "SUGGESTED EDIT", newCode ?? "",
      ].join("\n") }];
    } else if (isApply && llm.promptTemplates?.apply) {
      const rendered = llm.renderPromptTemplate(llm.promptTemplates.apply, [], {
        original_code: highlighted, new_code: newCode ?? "", filepath: getLastNPathParts(file, 1),
      });
      override = typeof rendered === "string" ? [{ role: "user", content: rendered }] : rendered;
    }
    const controller = ApplyAbortManager.getInstance().get(file);
    const stream = streamDiffLines({
      highlighted, prefix, suffix, input, language: getMarkdownLanguageTagForFile(file),
      type: isApply ? "apply" : "edit", newCode: newCode ?? "",
      includeRulesInSystemMessage: !!rulesToInclude && !isApply, modelTitle: llm.title ?? llm.model,
    }, llm, controller, override, rulesToInclude);
    const fileAfterEdit = await this.review(editor, target, stream,
      { input, streamId, toolCallId, selectedApply }, undefined, controller);
    if (fileAfterEdit && !isApply) {
      await this.trackEditInteraction({ model: llm, filepath: file, prompt: input, fileAfterEdit });
    }
    return fileAfterEdit;
  }

  async trackEditInteraction({
    model,
    filepath,
    prompt,
    fileAfterEdit,
  }: {
    model: ILLM;
    filepath: string;
    prompt: string;
    fileAfterEdit: string | undefined;
  }) {
    // Get previous code content for outcome tracking
    const previousCode = await this.ide.readFile(filepath);
    const newCode = fileAfterEdit ?? "";
    const previousCodeLines = previousCode.split("\n").length;
    const newCodeLines = newCode.split("\n").length;
    const lineChange = newCodeLines - previousCodeLines;

    // Store pending edit data for outcome tracking
    editOutcomeTracker.trackEditInteraction({
      streamId: EDIT_MODE_STREAM_ID,
      timestamp: new Date().toISOString(),
      modelProvider: model.underlyingProviderName,
      modelName: model.title ?? "",
      modelTitle: model.title ?? "",
      prompt: stripImages(prompt),
      completion: newCode,
      previousCode,
      newCode,
      filepath: filepath,
      previousCodeLines,
      newCodeLines,
      lineChange,
    });
  }
}
