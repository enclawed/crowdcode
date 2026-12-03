# Changelog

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
