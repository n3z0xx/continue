import { Core } from "core/core";
import { DataLogger } from "core/data/log";

import { ContinueGUIWebviewViewProvider } from "../ContinueGUIWebviewViewProvider";
import { editOutcomeTracker } from "../extension/EditOutcomeTracker";
import { VsCodeIde } from "../VsCodeIde";

import { VerticalDiffManager } from "./vertical/manager";

export async function processDiff(
  action: "accept" | "reject",
  sidebar: ContinueGUIWebviewViewProvider,
  ide: VsCodeIde,
  core: Core,
  verticalDiffManager: VerticalDiffManager,
  newFileUri?: string,
  streamId?: string,
  toolCallId?: string,
) {
  const file = verticalDiffManager.resolveReview(newFileUri, streamId, action === "reject");
  if (!file) return;
  const id = verticalDiffManager.getStreamIdForFile(file);
  if (!(await verticalDiffManager.clearForfileUri(file, action === "accept"))) return;
  if (id) await editOutcomeTracker.recordEditOutcome(id, action === "accept", DataLogger.getInstance());
}
