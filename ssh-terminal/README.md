# Continue SSH Terminal

Unofficial fork of [Continue VS Code 2.0.0](https://github.com/continuedev/continue/tree/v2.0.0-vscode). This guide covers VS Code on Windows or Linux connected to a Linux x64 VM through Remote-SSH. The Linux extension host runs foreground commands, streams stdout and stderr, and records the exit status in the tool result. It uses Continue's chat approval and opens no extra command confirmation dialog.

## Test setup

Use an actual **Remote-SSH** window, even on a Linux laptop. Opening a local folder runs the upstream local command path. A second Linux host or an existing SSH connection to localhost can exercise the remote path. For a first test, use an unprivileged account and an empty disposable folder. Check the SSH host has x86_64 architecture. VS Code Server and Remote-SSH must already be available offline. The included VSIX runs on the Linux host.

## Install on one VM first

1. Keep the previous VSIX for rollback. Back up your Continue configuration and check your current terminal policy. **An existing Automatic preference remains in effect** and the previous pilot's extra confirmation is gone.
2. Transfer the Linux x64 VSIX to the offline environment. If using the kit, check the VSIX against `SHA256SUMS` with `Get-FileHash -Algorithm SHA256 .\continue-ssh-linux-x64-2.0.0.vsix` on Windows or `sha256sum -c SHA256SUMS` in the extracted kit on Linux.
3. On the VS Code client, merge this setting into **Preferences: Open User Settings (JSON)**. Keep any other entries in `remote.extensionKind`.

   ```json
   {
     "remote.extensionKind": { "Continue.continue": ["workspace"] }
   }
   ```

4. Connect to the VM using Remote-SSH and open a single trusted project folder. This fork keeps the extension ID `Continue.continue` and version `2.0.0`. Uninstall the previous copy under **SSH** and reload the window before installing the replacement. Use **Extensions: Install from VSIX...** in the SSH window and verify the extension appears under **SSH**. Alternatively, with the VSIX on the VM, run this from its VS Code integrated terminal.

   ```sh
   code --install-extension ./continue-ssh-linux-x64-2.0.0.vsix --force
   ```

5. Open **Preferences: Open Remote Settings (JSON)** for the VM and merge the following. Project settings cannot enable this machine-scoped option.

   ```json
   {
     "continue.enableSshCommandCapture": true
   }
   ```

6. Run **Developer: Reload Window**. Check **Developer: Show Running Extensions** for **Continue SSH Terminal (unofficial fork)** on the SSH host. Disable automatic updates for this extension where available so the upstream version cannot replace the fork. Keep the existing model configuration on the VM. The extension host needs access to the inference endpoint. No new proxy or inference server is required for command capture.

## Pick the approval behavior

In Continue settings open **Tools → Built-in Tools → run_terminal_command**. Only change this tool.

| Setting | What to expect in Agent mode |
| --- | --- |
| Ask First (default) | Approve the command once in chat. |
| Automatic | Commands allowed by Continue's terminal policy, such as `pwd`, can run without prompting. Other commands can still require approval or be blocked. |
| Excluded | The agent cannot use this tool. |

Start with Ask First. Commands run with your Linux account's privileges and can access files outside the project. Tool output goes to the model. Use Automatic only in trusted projects with a suitably restricted account. The policy does not isolate processes or protect secrets in their output.

## Verify the VM and agent

1. In Agent mode with Ask First, request **Use run_terminal_command to run pwd and report the exact output**. Approve once in chat. Expect the VM project path and no additional confirmation. Check the actual tool card.
2. Request **Run** `echo ssh-out && echo ssh-err >&2` **and show both lines**. Look for both markers. Ask it to run `exit 7` separately and check the failure status on the tool card.
3. Ask the agent to run `cat /proc/sys/kernel/random/uuid` once and repeat the exact value. Compare its reply with the tool card from that same call. The kernel generates a fresh UUID on every read. A correct match shows the agent received output it could not predict from your prompt.
4. Change the tool to Automatic, start a new chat and repeat the `pwd` test. Expect no approval. If another tool asks for permission, check its own policy separately.

Each call starts a fresh login shell in the project folder. Use foreground, noninteractive commands with `waitForCompletion: true`. Continue's two-minute timeout applies. For interactive tasks, long builds or servers, use a regular SSH terminal. SSH calls fail before dispatch when capture is off, the extension is running locally, the workspace is untrusted or there are multiple folders. Other remote types retain their upstream behavior.

If you see the previous remote-output warning or an extra **Run on Linux VM** window, verify the displayed extension name and execution host and reinstall the VSIX after removing the old version. If a command is missing, verify the VM login shell's PATH and environment. The fork also skips separate `thinking` messages during Ctrl+I edits. The normal generated-code limit still applies, and reasoning embedded in plain text is unaffected.

The Apply action has no fork-specific changes. To roll back, remove this VSIX from the SSH host, reinstall the previous one, restore the previous settings and reload the window.

## Reproduce the offline package

From the repository root on the `ssh-terminal-v2` branch, use Python 3.10+ and the [original Linux x64 VSIX](https://marketplace.visualstudio.com/_apis/public/gallery/publishers/Continue/vsextensions/continue/2.0.0/vspackage?targetPlatform=linux-x64). The original SHA-256 must be `e06893353f943dd4ed87d5438474d77ea850e6033abdf2c0694e42cb754c4c22`. The hash is for the uncompressed HTTP response (a ZIP-format VSIX). Save it as `continue-linux-x64-2.0.0.vsix`. The output path must be new.

```sh
python3 ssh-terminal/build.py continue-linux-x64-2.0.0.vsix continue-ssh-linux-x64-2.0.0.vsix
```

The script patches the pinned upstream binary distribution using the fork's host and command changes. It updates the extension bundle, package metadata and VSIX manifest. Other entries, including the GUI and native dependencies, stay byte-identical after extraction. This is a modified, unofficial VSIX without an upstream signature. ZIP compression may differ between Python environments.

To check the packaged implementation with Node.js 20.20.1+ and a simulated VS Code host, including the GUI formatter used for the next model request, extract the trusted build into a fresh directory and run the test below. The final argument is optional and enables a real Bash subprocess check. Run the VM checks above separately.

```sh
python3 -m zipfile -e continue-ssh-linux-x64-2.0.0.vsix check-vsix
node --check check-vsix/extension/out/extension.js
node ssh-terminal/test.cjs check-vsix/extension/out/extension.js /bin/bash
```

When using the extracted offline kit, run the same checks from the kit directory and replace `ssh-terminal/test.cjs` with `test.cjs`.

The source-level tests in `core/tools/implementations/runTerminalCommand.vitest.ts` also cover SSH dispatch, including a Linux-only subprocess case. The VSIX builder and packaged tests do not require npm downloads.
