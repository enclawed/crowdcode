# Changelog

## 1.0.7

- **DGX Spark:** the GB10 is sized at its installed 128 GB of unified memory (Linux reports a little less) and shown as memory shared with the processor. Setup no longer asks whether other programs use the GPU: on unified memory, what is in use is the system's own, not another program's share.
- **Install without sudo:** the install guide, the site and the messages lead with Node.js 22 installed by nvm in your home folder; the installer brings its own Node.js when the computer has none.

## 1.0.6

- **NVIDIA DGX Spark (GB10) and other GPUs that share system memory:** CrowdCode™ found no GPU there, because `nvidia-smi` reports their memory as `[N/A]`, and offered only models for the CPU. Such a GPU is now found as unified memory, sized by the system's memory, with the GB10's memory bandwidth (273 GB/s) and FP8. Fine-tuning's check of free GPU memory reads the system's free memory on these GPUs.
- **Choosing a model on a new computer:** llama.cpp, once installed from the model menu, is no longer offered for installation again at the next choice. A GGUF lookup that cannot reach Hugging Face (network, proxy, a refusal) says what failed, instead of "no Q4_K_M GGUF build found". An ARM processor that Node.js names "unknown" (DGX Spark) is named from the system's description.
- **Too old a Node.js** is refused at start with the version found and how to install Node.js 22, instead of failing deep inside.
- **The second factor over SSH, in the terminal alone:** with Enclawed 2.0.21, an authenticator app's code (Google or Microsoft Authenticator, 1Password, Authy …) is a second factor: `enclawed auth enroll --totp --label phone` draws a QR code in the terminal, and the code is asked for in the terminal, first when you are connected through SSH. It is the weakest factor Enclawed accepts (its secret is kept on that computer); a security key or a passkey is stronger where you can use one. `/factor` and `ccode doctor` list it. Over SSH, the passkey prompt prints the `ssh -L` command that opens its page in the browser of the computer you are at.
- **Enclawed 2.0.21:** also its dependency advisories of 2026-12-09 (linkedom 0.18.15, css-what 8.1.0).

## 1.0.5

- **Sessions see each other and share the model:** sessions on one computer (terminal and browser) know each other by easy names that follow from each session's own key (`gorilla6 [3fa9c2]`: a species and a digit); `/sessions`, `/send NAME message`, `ccode sessions`; the model has `list_sessions`, `read_messages` and `send_message` (Enclawed asks before each message it sends). Messages are signed and checked (sender, recipient, freshness, replay, size), shown as plain text, never counted as the person's words and never start a task. Sessions opening at the same moment start a model server only once (a launch lock); it stops with the last session using it.
- **Every installer leaves one CrowdCode™:** once the new version has passed its checks, the installer scripts remove their own earlier versions and an older copy from `npm install -g`; the desktop app removes its earlier versions and older copies from npm and the installer scripts; `npm install -g` removes the installer scripts' copy, as before. Settings and history stay; a copy a running session uses stays until next time; a newer copy is never removed. `CROWDCODE_KEEP_OLD` is gone: nothing keeps an older, unpatched copy.
- **Projects in OneDrive, iCloud Drive, Dropbox or Google Drive:** a file that cloud storage had not downloaded stopped every task with `ETIMEDOUT: connection timed out, read`. It is now read again a few times; if it still fails, the message names the file and how to keep the folder on the computer. A session opening a project in cloud storage says so.
- **Downloads resume by themselves:** a model download from Hugging Face, and Ollama pulling a model, continue where they stopped when the connection drops or stalls (a few tries, waiting longer each time); when they give up, the message says what failed and that running it again resumes.
- **Enclawed 2.0.19:** where no program can get the seccomp listener Enclawed's name guard needs (WSL 2 with `networkingMode=mirrored`, LXD with system-call interception), containment is reported unavailable with that reason before anything starts, and Enclawed asks about or refuses what it would have contained; before, every contained command failed with exit 126. Also its dependency advisories of 2026-12-06 (dompurify, minimatch).
- **Phones and WSL:** the guide now forwards the phone port from Windows to WSL instead of switching WSL to mirrored networking, which leaves containment unavailable.

## 1.0.4

- **Everything from the page, no terminal:** with no model set up, `ccode web` runs the setup in the page, its choices as buttons; a model that doesn't start offers setup or a retry. All of CrowdCode™'s own commands (models, servers, doctor, bench, fine-tuning, installing runtimes, the guide) run from the menu or `/ccode …`, each in a card with its output and buttons for its questions.
- **Phones on your network:** `ccode web --lan` (or **Allow phones** in the app) serves the session over HTTPS with this computer's own certificate. Phones pair by QR code, or find the computer by themselves on the network and pair with a 6-digit code and a certificate check; every device then signs in with Enclawed's second factor. Paired devices are listed and forgotten from the page.
- **The CrowdCode™ app for Android** (APK): finds or pairs with your CrowdCode™ computer, pins its certificate, and shows its sessions, with the microphone and the camera.
- **Fixed:** a model server set up by its address (setup's "a server that is already running") made every session fail to start. Two sessions open in one browser no longer sign each other out.
- **Download and double-click, no terminal:** installers for Windows (`.exe`, x64 and ARM), macOS (`.app` in a `.dmg` or a `.zip`, Apple silicon and Intel) and Linux (`.deb`, amd64 and arm64). Each gets its own Node.js from nodejs.org, checked against the fingerprint built into the download, then a page in the browser shows the license, installs CrowdCode™ with its progress and its checks, and opens project folders, each one as `ccode web` in a new tab: recent projects, a folder picker, "Allow phones on this network", updates, Uninstall and Quit. Built by `node installer/build.mjs`.
- **npm replaces the installer's copy:** `npm install -g enclawed-crowdcode` removes an earlier install by `install.sh` or `install.ps1` (its commands, and its folder unless a session from it is running), so the new `ccode` is the one that runs. Only files carrying the installer's mark are removed; settings and history stay. `CROWDCODE_KEEP_OLD=1` keeps it.
- **NVIDIA Nemotron:** Nemotron 3.5 Lightning, Nemotron 3 Nano (30B and 4B), Super, Ultra and Nano Omni are in `ccode models`, with Ollama's names. vLLM starts them with NVIDIA's settings: tool calls, thinking kept apart, Mamba state at full precision. Their memory needs are scored correctly: a context cache only for their few attention layers, and 4-bit builds about 20% larger. GGUF builds are found for NVIDIA's `…-BF16` names, and the model's own build comes before others' changed versions.
- **The web interface:** `ccode web` shows the session in your browser, on a computer or a phone: replies as formatted text, a card per action with Enclawed's verdict, diffs of every change, buttons for Enclawed's questions, the queue and Send now, `/` commands with completion, `?commands`, files by button, drop or paste, the microphone, and the lock. The same session and the same Enclawed checks as the terminal; it answers on this computer only, to the address with the session's secret.

## 1.0.3

- **The install says how it went:** after `npm install -g enclawed-crowdcode` (and the installers), the CrowdCode™ logo, the version installed, and checks with what to do: Node.js 22, the Enclawed engine loading, contained commands on this system, and whether your shell finds the new `ccode` (npm's folder on PATH, or an older `ccode` first). A missing must-have fails the install with its reason.

## 1.0.2

- **Proving it's you at launch** (off by default; `/factor on launch`): before any model server starts, Enclawed's session-start check asks for the Enclaweder's code when one is connected, or your security key or passkey when not; `ccode -p` uses Enclawed's unlock ticket.
- **One sign-in across Enclawed systems:** `/factor store` chooses the enrollment Enclawed checks; by default Enclawed's own, else Enclawed Code's, so a passkey set up for Enclawed Code works as it is.
- **Screen lock:** `/lock` or Ctrl+X then L; by itself after N minutes without a key with `/lock after N` (off by default). An animated screen hides the session; tasks keep running and their output waits; only Enclawed's second factor opens it.

## 1.0.1

- **Enclawed 2.0.17.** Its history store no longer erases saved versions when given limits without a maximum age; history holds 10 GiB by default and can live on another filesystem (`ENCLAWED_HISTORY_DIR`); whole shell scripts with loops, background jobs and `${PIPESTATUS[n]}` run contained. CrowdCode™'s tests and release gates pass on it, as on 2.0.16.

## 1.0.0

The first release of Enclawed CrowdCode™: a free coding agent on local open models, with every action decided by the Enclawed engine (2.0.16) before it runs.

- **Coding agent:**
  - reads, writes, edits, finds files and searches code;
  - runs tests and commands, contained by Enclawed where it can contain them;
  - keeps a change only when its checks pass;
  - writes a signed run receipt for every task;
  - `/undo` puts back the last task's changes.
- **Answering Enclawed:** one key and Enter: Enter approves, `d` denies, `a` always approves that command in the project, `r` approves and reports the question to Enclawed as a bug (a saved report and a mail draft to security@enclawed.com). Only a key pressed after the question appears counts.
- **The input line stays on screen while the model works:** messages typed meanwhile are queued and run when the task ends; Ctrl+S (or Ctrl+X then S) sends them to the model now, cutting the reply it is writing.
- **Helper agents:** the model can start helpers on the same model that work at the same time (`spawn_agent`). Enclawed decides each helper and every action it takes; a helper's changes are kept or rolled back with the task.
- **Speaking:** Ctrl+R (or `/voice`) records from the microphone you pick with `/mic`; a local model that hears audio turns it into text in the input line, to check and send. Enclawed decides each recording before it reaches the model, and records it.
- **Second factor, when you want it:** `/factor on commands|always|undo|all` makes your own `?commands`, "always" answers and `/undo` wait for Enclawed's second factor (security key, passkey, or the Enclaweder's code), checked and audited by Enclawed. Off by default; turning it off needs the factor.
- **`?command`:** run a shell command yourself. Enclawed decides it and records it in its audit log; the model sees the output.
- **Everything through Enclawed:** attachments are reads Enclawed decides, and every line you enter is recorded in its audit log.
- **"Always" answers:** allow that command (as Enclawed words it) from now on in the project. `ccode approvals` lists and forgets these rules. Enclawed decides what each rule covers, and every use of one is in its audit log.
- **Models:** any open model, scored for your computer; four runtimes (vLLM, llama.cpp, Ollama, AirLLM), started and stopped by CrowdCode™; `/model` switches mid-conversation; `ccode install` installs a runtime in CrowdCode™'s own folder. Models can also run on another computer, over SSH or at a URL.
- **Context:** long conversations are fitted to the model, with old tool output cut first and earlier turns summarized; `/compact` does it on request. `CROWDCODE.md` or `AGENTS.md` give project instructions.
- **Attachments:** paste screenshots or files, drop them in, or name them with `@path`. Documents become text; images, audio and video go to the model or to a local media model.
- **Fine-tuning:** `ccode train` learns from the sessions you approve, as LoRA adapters you can plug in, with an accurate ETA, on this or another computer. Every round must keep its lessons, its general coding, and its benchmark score. Sessions are labeled into a fixed set of topics.
- **Checks:**
  - `ccode bench` scores a model on real coding tasks;
  - `ccode doctor` checks the setup and says how to fix what is wrong.
- **License:** MIT with an attribution requirement: every work that includes, changes or is derived from CrowdCode™, and every work created with it, carries the credit "Created with CrowdCode™. CrowdCode is copyright 2026 Enclawed, Inc., released under MIT license." and a complete copy of the license (LICENSE, NOTICE).
- **Platforms:** Linux and WSL, where Enclawed runs commands contained. On macOS, Windows, Android (Termux) and iOS/iPadOS (iSH; or over SSH from an iPhone or iPad to a computer), CrowdCode™ runs and Enclawed decides every action, but Enclawed cannot contain commands there yet, so it asks about or refuses what it would contain.
