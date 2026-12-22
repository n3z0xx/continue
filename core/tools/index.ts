import { ConfigDependentToolParams, Tool } from "..";
import { isRecommendedAgentModel } from "../llm/toolSupport";
import * as toolDefinitions from "./definitions";

// Clone the definition so loading an SSH profile never changes local tools.
function sshForegroundTool(tool: Tool): Tool {
  const parameters = tool.function.parameters!;
  const description =
    "Run a foreground command in the Linux SSH workspace using a fresh login shell. " +
    "Omit waitForCompletion or set it to true. Do not start background jobs, " +
    "use administrator privileges or edit files with shell commands. Use the edit tools for changes.";
  return {
    ...tool,
    function: {
      ...tool.function,
      description,
      parameters: {
        ...parameters,
        properties: {
          ...parameters.properties,
          waitForCompletion: { type: "boolean", enum: [true], description: "Always true on SSH." },
        },
      },
    },
    systemMessageDescription: {
      ...tool.systemMessageDescription,
      prefix: description + " Use the run_terminal_command tool. For example:",
    },
  };
}

// I'm writing these as functions because we've messed up 3 TIMES by pushing to const, causing duplicate tool definitions on subsequent config loads.
export const getBaseToolDefinitions = (remoteName?: string) => [
  toolDefinitions.readFileTool,
  toolDefinitions.createNewFileTool,
  remoteName === "ssh-remote"
    ? sshForegroundTool(toolDefinitions.runTerminalCommandTool)
    : toolDefinitions.runTerminalCommandTool,
  toolDefinitions.globSearchTool,
  toolDefinitions.viewDiffTool,
  toolDefinitions.readCurrentlyOpenFileTool,
  toolDefinitions.lsTool,
  toolDefinitions.createRuleBlock,
  toolDefinitions.fetchUrlContentTool,
];

export const getConfigDependentToolDefinitions = async (
  params: ConfigDependentToolParams,
): Promise<Tool[]> => {
  const { modelName, enableExperimentalTools, isRemote } = params;
  const tools: Tool[] = [];

  tools.push(await toolDefinitions.requestRuleTool(params));
  tools.push(await toolDefinitions.readSkillTool(params));

  tools.push(toolDefinitions.searchWebTool);

  if (enableExperimentalTools) {
    tools.push(
      toolDefinitions.viewRepoMapTool,
      toolDefinitions.viewSubdirectoryTool,
      toolDefinitions.codebaseTool,
      toolDefinitions.readFileRangeTool,
    );
  }

  if (modelName && isRecommendedAgentModel(modelName)) {
    tools.push(toolDefinitions.multiEditTool);
  } else {
    tools.push(toolDefinitions.editFileTool);
    tools.push(toolDefinitions.singleFindAndReplaceTool);
  }

  // missing support for remote os calls: https://github.com/microsoft/vscode/issues/252269
  if (!isRemote) {
    tools.push(toolDefinitions.grepSearchTool);
  }

  return tools;
};

export function serializeTool(tool: Tool) {
  const { preprocessArgs, evaluateToolCallPolicy, ...rest } = tool;
  return rest;
}
