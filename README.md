<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo/crowdcode-logo-dark.svg">
  <img alt="Enclawed CrowdCode™" src="assets/logo/crowdcode-logo-light.svg" width="360">
</picture>

# Enclawed CrowdCode™

*We the People AI*

A free coding agent that runs on local models, with every tool call decided by the [Enclawed](https://github.com/enclawed/enclawed-oss) engine before it runs.

- **Models:**
  - **Any open model, scored for your computer:** `ccode models` lists well-known open models, and `ccode models search` covers all of Hugging Face. Each gets a 0–100 score from how it fits your GPU, how much context fits beside it, and its speed.
  - **Four runtimes:** vLLM, llama.cpp, Ollama or AirLLM, each started and stopped by CrowdCode™. vLLM is preferred on NVIDIA GPUs, because it is faster and the one CrowdCode™ fine-tunes with. AirLLM runs models far bigger than the GPU, one layer at a time, very slowly: for unattended work.
  - **Switching:** `/model` changes the model mid-session and keeps the conversation.
- Give it what you are looking at: paste a screenshot or copied files (Ctrl+V, or Alt+V in Windows Terminal, or `/paste`), drop files into the terminal, or name them with `@path`. PDFs, Word, Excel, PowerPoint, OpenDocument and HTML become text. Images, audio and video go to the model when it can read them. Otherwise a local media model describes or transcribes them for it. Clipboard paste works on Windows, WSL, macOS and Linux (Wayland and X11); on Android and iOS/iPadOS, copied text.
- **Talk to it while it works:** the input line stays; Enter queues your next message, Ctrl+S sends it now. **Speak** with Ctrl+R from the microphone you pick with `/mic`; a local model turns it into text.
- **Helper agents** on the same model, side by side, each of their actions decided by Enclawed.
- **Everything goes through Enclawed**, your own actions too: `?command` runs a shell command yourself, decided and recorded by Enclawed; attachments and recordings are reads it decides. `/factor` puts your own commands, "always" answers or `/undo` behind Enclawed's second factor (security key, passkey, or the Enclaweder's code).
- Sessions are kept locally as fine-tuning candidates (never ones holding a credential); nothing is trained on until you approve it (`crowdcode training`). `--no-keep-session` turns this off.
- **Fine-tuning on your own sessions** with `ccode train`, overnight, while you're not coding, or on another computer (`--on`):
  - **Choosing:** pick the sessions to learn from in `ccode training`. Each is summarized and given a field (physics, testing, finance, and so on) by the model.
  - **Corrections:** `/undo` followed by a kept redo becomes a lesson.
  - **Rounds:** each round is a LoRA adapter, the weights' change kept apart from the model.
  - **The check:** vLLM checks every round for forgetting before it's used.
  - **Time:** progress and ETA are measured on your GPU.
  - **Taking it with you:** `ccode patch export` takes a round elsewhere.
- Edits keep history and can be undone; tests, builds and scripts run contained; read-only commands run directly. Questions are kept for what can neither be undone nor checked.
- `--verify-cmd` keeps a run's changes only when your command passes and nothing was refused; otherwise the run is rolled back.
- Every run ends with a signed run receipt (`crowdcode receipt verify FILE`). A receipt signed by the local software key is self-attested; peers check a run by re-running its verify command.

Linux and WSL with everything. Also macOS, Windows, Android (in Termux) and iPhone/iPad (in iSH, or over SSH to a computer): every action is decided by Enclawed there too, but Enclawed cannot contain commands there yet, so it asks about or refuses what it would contain. Node.js 22 or later. See the [install guide](docs/guide/01-install.md), and the whole [user guide](docs/guide/) (`npm run guide` builds it as web pages and a PDF).

```sh
npx -y enclawed-crowdcode@latest     # installs it for you (no sudo; brings Node.js 22 if yours is older), then sets it up
# or, with no Node.js at all: curl -fsSL https://enclawed.com/crowdcode/install.sh | bash
# or, from this folder: bash scripts/install.sh (Windows: scripts\install.ps1)
ccode setup                          # where the models run: here, another computer (SSH), or an address
cd your-project && ccode             # starts the models, opens a session; /exit stops them
```

The [user guide](docs/guide/) explains everything in plain words; `node scripts/build-guide.mjs` renders it as web pages and a PDF, and `/guide QUESTION` (or `ccode guide "QUESTION"`) answers from it.

Without the installer (where `npm install -g` may write its global folder; on Ubuntu's packaged Node.js it may not: use `npx -y enclawed-crowdcode@latest` there):

```sh
npm install -g enclawed-crowdcode
hf download Qwen/Qwen2.5-Coder-32B-Instruct --local-dir ~/models/Qwen2.5-Coder-32B-Instruct
"$(npm root -g)/enclawed-crowdcode/scripts/vllm-serve.sh" ~/models/Qwen2.5-Coder-32B-Instruct &
crowdcode models --digest            # once: pin the base weights (recorded in every receipt)
cd your-project
crowdcode                            # interactive
crowdcode -p "make the failing test pass" --verify-cmd "npm test"
```

Images, audio and video with a text-only coding model: serve a model that reads them next to it, and CrowdCode™ finds it on the usual ports or through `--media-base-url`. For example:

```sh
hf download Qwen/Qwen2.5-Omni-7B --local-dir ~/models/Qwen2.5-Omni-7B
PORT=8001 LORA=0 KV_CACHE=4G MAX_MODEL_LEN=12288 "$(npm root -g)/enclawed-crowdcode/scripts/vllm-serve.sh" ~/models/Qwen2.5-Omni-7B &
crowdcode --media-base-url http://127.0.0.1:8001/v1
```

`KV_CACHE` sets the second server's context cache directly, which is what works when two servers share one GPU (and under WSL, where vLLM cannot tell its own GPU memory from other processes'). A vision model already loaded in Ollama also works for images; to use one that is not loaded, pass `--media-model NAME`. Install poppler's `pdftotext` for the best PDF text; without it a built-in reader is used.

Every start shows a quip from the crowd. Add your own, one per line, in `~/.config/crowdcode/quips.txt` (or the file `CROWDCODE_QUIPS_FILE` names).

`crowdcode --help` lists every option. Design, run receipt format and threat model: [DESIGN.md](DESIGN.md).

## License and credit

MIT License with an attribution requirement ([LICENSE](LICENSE)). Copyright (c) 2026 Enclawed, Inc.

Free to use, copy, change and share. Every work that includes, changes or is derived from CrowdCode™, and every work created with it, carries:

1. this credit:

   > Created with CrowdCode™. CrowdCode is copyright 2026 Enclawed, Inc., released under MIT license.

2. a complete, unmodified copy of CrowdCode™'s [LICENSE](LICENSE).

Put both where your work's credits or license information go (its README, a NOTICE or LICENSE file, its documentation, an "about" screen). [NOTICE](NOTICE) has the line ready to copy.
