# Continue SSH Terminal, revision 5

Unofficial fork of [Continue VS Code 2.0.0](https://github.com/continuedev/continue/tree/v2.0.0-vscode). This guide covers VS Code on Windows or Linux connected to a Linux x64 VM through Remote-SSH. The Linux extension host runs foreground commands, streams stdout and stderr, and records the exit status in the tool result. It uses Continue's chat approval and opens no extra command confirmation dialog.

## What changed in revision 5

This is a test candidate. Use disposable files in a separate Remote-SSH profile until the live tests below pass.

- Ctrl+I and Chat Apply open a read-only VS Code diff with two in-memory documents under the continue-review scheme. The target stays untouched through generation and review. Reject or close the review tab to discard it. Review one complete proposal at a time. The old per-block shortcuts do not apply changes.
- Use Accept Diff (Ctrl+Shift+Enter) or Reject Diff (Ctrl+Shift+Backspace) in the review tab, its title buttons or the Continue controls. Accept rechecks the original document identity, version and content, then makes one edit. Previously dirty files remain unsaved by the extension. VS Code's own Auto Save policy still applies to your real edits. Existing Agent tool approval settings remain in force, including automatic acceptance for permitted tools.
- Apply refuses blank and reasoning-only output. Selected Apply requests only the replacement. It compares declarations and imports in both complete documents using the existing Tree-sitter grammars. This permits longer comments, helpers nested inside a selected function and ordinary shared expressions. If the original is incomplete or a grammar is unavailable, the fallback checks declaration names and surrounding text. These checks cannot prove semantic correctness. Review the complete diff and retry without a selection for intentional wider changes.
- Chat Apply errors stay on the Apply control until retry. Model-backed edits still require sufficient output tokens. For OpenAI-compatible chat endpoints, put useLegacyCompletionsEndpoint: false inside the Apply model's env mapping or the Chat fallback.
- New files use a virtual preview with no draft or placeholder. Accept creates a new file exclusively inside an existing directory of a trusted filesystem workspace. Existing paths and open drafts are protected. Creation uses the extension host filesystem, so virtual storage providers are unsupported. The extension does not create missing directories.
- Inline edits reserve the source before model lookup. The webview catches the Reject shortcut during setup. Cancellation while the diff opens checks for late tabs by proposal URI. With multiple unresolved targets and no editor, dismiss the intended proposal explicitly. HTTP failures display the status when the server or adapter supplies it.
- Run the live laptop checks below. The verifier uses the packaged Python, JavaScript and TypeScript grammars and simulated editor APIs.

### Retained from revision 3

- A foreground command reserves its ID during host lookup. Stop can cancel a pending launch, duplicate active IDs are refused, and final output flushes no longer leave a timer behind. Shell syntax can still launch a fully redirected child that outlives the command. Do not rely on Stop to manage jobs after their foreground command has completed.
- The builder probes Node's strip-only API and reports stderr. It no longer requests transform mode.

### Retained from revision 2

- Ctrl+I keeps separate reasoning out of the preview and token counter with or without a system rule on chat-only models. For OpenAI-compatible chat endpoints, set `env.useLegacyCompletionsEndpoint` to `false` on the edit model. This filter cannot identify reasoning embedded in ordinary source text.
- Stop Terminal and the two-minute timeout signal the SSH command's process group. After five seconds, remaining group members receive SIGKILL. Processes that deliberately leave the group may survive. The runner retains the command until close or a spawn error.
- The SSH tool only offers foreground execution. The background button is hidden on SSH. Local sessions retain their existing controls.
- Each output stream decodes UTF-8 separately. Large results keep about 4K characters at the start and 12K at the end with an explicit omission marker. Partial updates are limited to roughly ten per second plus a final flush. Redirect verbose logs to a file if you need the full output.

## Offline check on a Linux test machine

Extract the kit into a fresh directory, open it in a terminal and run the following. Use a regular account. No VS Code instance, network connection or model is required for this step.

```sh
sha256sum -c SHA256SUMS
python3 verify.py
```

The check requires Node.js 20.20.1+, Python 3.10+, Bash and Linux /proc. It runs the packaged functions with a simulated VS Code host and scripted model deltas. It also starts short-lived Bash processes in separate groups, tests Stop and timeout, and checks for surviving children. Expect four live Linux pass lines including the timeout case. It uses a shorter timeout in the test process. Run the separate Remote-SSH checks below before rollout.

## Test setup

Use an actual **Remote-SSH** window, even on a Linux laptop. Opening a local folder runs the upstream local command path. A second Linux host or an existing SSH connection to localhost can exercise the remote path. For a first test, use an unprivileged account and an empty disposable folder. Check the SSH host has x86_64 architecture. VS Code Server and Remote-SSH must already be available offline. The included VSIX runs on the Linux host.

## Install on one VM first

1. Keep the previous VSIX for rollback. Back up your Continue configuration and check your current terminal policy. **An existing Automatic preference remains in effect** and the previous pilot's extra confirmation is gone.
2. Transfer the Linux x64 VSIX to the offline environment. If using the kit, check the VSIX against `SHA256SUMS` with `Get-FileHash -Algorithm SHA256 .\continue-ssh-linux-x64-2.0.0-ssh.5.vsix` on Windows or `sha256sum -c SHA256SUMS` in the extracted kit on Linux.
3. On the VS Code client, merge this setting into **Preferences: Open User Settings (JSON)**. Keep any other entries in `remote.extensionKind`.

   ```json
   {
     "remote.extensionKind": { "Continue.continue": ["workspace"] }
   }
   ```

4. Connect to the VM using Remote-SSH and open a single trusted project folder. This fork keeps the extension ID `Continue.continue` and version `2.0.0`. Uninstall the previous copy under **SSH** and reload the window before installing the replacement. Use **Extensions: Install from VSIX...** in the SSH window and verify the extension appears under **SSH**. Alternatively, with the VSIX on the VM, run this from its VS Code integrated terminal.

   ```sh
   code --install-extension ./continue-ssh-linux-x64-2.0.0-ssh.5.vsix --force
   ```

5. Open **Preferences: Open Remote Settings (JSON)** for the VM and merge the following. Project settings cannot enable this machine-scoped option.

   ```json
   {
     "continue.enableSshCommandCapture": true
   }
   ```

6. Run **Developer: Reload Window**. Check **Developer: Show Running Extensions** for **Continue SSH Terminal (unofficial fork, revision 5)** on the SSH host. Disable automatic updates for this extension where available so the upstream version cannot replace the fork. Keep the existing model configuration on the VM. The extension host needs access to the inference endpoint. No new proxy or inference server is required for command capture.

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

5. In an isolated SSH window, run `sleep 15` through the agent, confirm that **Move to background** is absent and click Stop Terminal. Check the process is gone from the SSH host. Use the offline check above for the SIGTERM-resistant cases.
6. Re-run Ctrl+I on a disposable two-line file with no rules and then with a rule. If using the scripted lab, run `LAB-edit Change 1 to 2.` both times. Expect only `value = 2` in the replacement, with no reasoning sentinel. Reject both previews. With the actual model, check the preview and confirm the model sends separate reasoning deltas before drawing conclusions about the filter.
7. With the scripted lab, run `LAB-edithuge Change 1 to 2.` on the first line of `value = 1\nother = 3\n`. Reject during reasoning (try 180 ms), during slow code output and after the preview. Check disk bytes, buffer text and dirty state after each. Repeat with an unsaved change on the second line. It should stay in memory and off disk. Accept a completed preview once and check for exactly one replacement. Type during generation and verify the stale preview is discarded.
8. With the attached file active and no selection, use Chat to request one changed function and press Apply on its code block. Script the second response as the complete updated file with separate reasoning deltas. Verify one proposed function change, no sentinel or unrelated deletions. Repeat with the function selected, then with the real Inkling endpoint. Test an identical response for the no-change message.
9. Repeat empty, whitespace-only and reasoning-only Apply. Expect no preview, no writes and visible feedback. When only a function is selected, return a whole module and check refusal. Retry with only the replacement. Test dropped and over-limit streams and a successful retry.
10. Set Auto Save to afterDelay at 500 ms in the disposable lab. Observe the source and disk during a completed review for at least 3 seconds. Expect no modification until Accept. Reject, close the tab, switch files, and change the source after the preview opens. Stale Accept should refuse to write. Check the original dirty flag, absence of stale UI, and both title buttons, shortcuts and Chat controls. Restore lab settings afterwards.
11. Repeat the first Ctrl+I after a cold launch, reject at 180 ms, then trigger Reject at the first virtual document open. Check for late tabs, pending tickets and remaining content. Repeat with another file open.
12. With a selected Python function, return reformatted siblings plus imports. Confirm refusal. Try a valid 15-line function and a line shared with another function. Both should review. Repeat with an Angular-style TypeScript class and JavaScript. Check selection boundaries and unchanged siblings.
13. Use Create file with an absent path. Confirm no file before approval or after Reject. Accept a fresh proposal and check bytes. Create a competing file or open a draft before Accept and verify preservation. Trigger HTTP 400 and retry.
14. Test a local VS Code folder separately. The local background action should still be available.

Each call starts a fresh login shell in the project folder. Use foreground, noninteractive commands with `waitForCompletion: true`. Continue's two-minute timeout applies. For interactive tasks, long builds or servers, use a regular SSH terminal. SSH calls fail before dispatch when capture is off, the extension is running locally, the workspace is untrusted or there are multiple folders. Other remote types retain their upstream behavior.

If you see the previous remote-output warning or an extra **Run on Linux VM** window, verify the displayed extension name and execution host and reinstall the VSIX after removing the old version. If a command is missing, verify the VM login shell's PATH and environment. The fork also skips separate `thinking` messages during Ctrl+I edits. The normal generated-code limit still applies, and reasoning embedded in plain text is unaffected.

To roll back, remove this VSIX from the SSH host, reinstall the previous one, restore the previous settings and reload the window.

## Reproduce the offline package

From the repository root on the `ssh-terminal-r5` branch, use Python 3.10+, Node.js 24 LTS (recommended for built-in TypeScript stripping, also tested locally with 25.2.1) and the [original Linux x64 VSIX](https://marketplace.visualstudio.com/_apis/public/gallery/publishers/Continue/vsextensions/continue/2.0.0/vspackage?targetPlatform=linux-x64). The original SHA-256 must be `e06893353f943dd4ed87d5438474d77ea850e6033abdf2c0694e42cb754c4c22`. The hash is for the uncompressed HTTP response (a ZIP-format VSIX). Save it as `continue-linux-x64-2.0.0.vsix`. The output path must be new.

```sh
python3 ssh-terminal/build.py continue-linux-x64-2.0.0.vsix continue-ssh-linux-x64-2.0.0-ssh.5.vsix
```

No npm install is required. The script patches the pinned upstream binary distribution using the fork's host and command changes. It updates the extension bundle, GUI bundle, package metadata and VSIX manifest. Other entries, including native dependencies, stay byte-identical after extraction. This is a modified, unofficial VSIX without an upstream signature. ZIP compression may differ between Python environments.

From the repository root run `python3 ssh-terminal/verify.py continue-ssh-linux-x64-2.0.0-ssh.5.vsix` to check the rebuilt package. For the offline kit run `python3 verify.py` from the extracted directory.
