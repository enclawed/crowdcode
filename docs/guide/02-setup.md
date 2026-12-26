# Setting up your models

CrowdCode™ talks to a **model server**: the program that runs the AI model. Run the guided setup once, and again any time you want to change something:

```
ccode setup
```

It asks plain questions, checks each answer, and writes two files for you. You never need to edit them by hand.

**In the desktop app** the same setup runs in the page, with buttons, progress bars and a check after every step; it starts by itself after the install, and **Change model** on the home page runs it again (see [Installing](01-install.md#download-and-double-click-no-terminal)). In a project opened from the app, a message that would name a `ccode` command shows a button instead, which runs the fix in the page; a model that is missing when a project opens starts the setup there.

## Where can the model run?

**1. On this computer.** Setup looks at your GPU and memory and lists the models that fit, each with a score for how well it runs here. Pick one by number, or type any Hugging Face model id. CrowdCode™ then:

- downloads the model, or has Ollama pull it, if it isn't here yet;
- chooses the runtime and precision that suit your computer, from vLLM, llama.cpp, Ollama and AirLLM;
- sets the context to what fits in memory.

Your choices are explained in [Choosing a model](#choosing-and-switching-models).

CrowdCode™ starts the model when it opens and stops it when it closes.

**2. On another computer, over SSH.** Use this for a GPU machine in your office, your lab, or a rented one on the internet. CrowdCode™ logs in with an SSH key (never a password), starts the model there, and stops it when you quit. The model stays private to that machine. CrowdCode™ reaches it through an encrypted SSH tunnel, so nothing is opened on the network.

If setup says it can't log in yet, create a key and copy it over once:

```
ssh-keygen -t ed25519
ssh-copy-id you@gpu-box
```

**3. At an address.** Use this for a server someone already runs, for example `http://gpu-box.lan:8000/v1`. CrowdCode™ uses it but never starts or stops it. If it needs an API key, setup asks for the *name* of an environment variable holding the key. The key itself never goes in CrowdCode™'s files.

**4. Nothing special.** CrowdCode™ finds a model server already running on this computer: vLLM, llama.cpp's `llama-server`, or Ollama.

## Choosing and switching models

```
ccode models                          # open models, scored for this computer
ccode models search qwen coder        # anything on Hugging Face, scored the same way
ccode models info Qwen/Qwen3-8B       # one model in detail, for each runtime
ccode models use Qwen/Qwen3-8B        # make it the coding model (downloads it first)
```

In a session, `/model` shows the same list and `/model 3` (or `/model ORG/NAME`) switches to a model. The model server restarts with it and your conversation carries on. `/model search NAME` finds any other model.

The **score** (0–100) says how usable a model is on *your* computer:

- whether it fits in GPU memory, and at what precision: full (BF16), FP8, or a 4-bit build;
- how much conversation fits next to it;
- how fast it will answer.

"trains here" means CrowdCode™ can fine-tune it on this GPU.

### Runtimes

| Runtime | Good for | Notes |
|---|---|---|
| **vLLM** | NVIDIA GPUs | The fastest, and the only one CrowdCode™ fine-tunes with. Uses the model's original files from Hugging Face. |
| **llama.cpp** (`llama-server`) | NVIDIA, Apple silicon, CPU | Runs GGUF builds (compressed copies). CrowdCode™ downloads the right one from Hugging Face. |
| **Ollama** | NVIDIA, Apple silicon, CPU | Pulls models itself (from ollama.com, or any Hugging Face GGUF as `hf.co/ORG/REPO`). If an Ollama is already running, CrowdCode™ uses it and never stops it, but unloads the model it loaded when you quit. |
| **AirLLM** | NVIDIA | Runs models far bigger than your GPU, such as a 70B model on an 8 GB laptop GPU, by loading one layer at a time. It is **very slow**: every word reads the whole model from disk again, so one reply takes many minutes. CrowdCode™ offers it only for models nothing else can run here. Free and open source (Apache-2.0). |

To pick a runtime yourself, use `ccode models use NAME --engine llama.cpp`.

If a runtime is missing, CrowdCode™ offers to install it in its own folder, with no administrator rights needed:

```
ccode install vllm         # a Python environment with vLLM (several GB)
ccode install llama.cpp    # the prebuilt llama-server that matches your GPU, checked before use
ccode install airllm       # a Python environment with AirLLM (several GB)
ccode install trainer      # the training environment ccode train uses (about 6 GB; see Fine-tuning)
```

Ollama installs system-wide, so CrowdCode™ shows you the command for it instead of running it.

### NVIDIA Nemotron

CrowdCode™ runs NVIDIA's open Nemotron models. They are in `ccode models`, and `ccode models search nemotron` finds the others:

| Model | For | Fits |
|---|---|---|
| **Nemotron 3.5 Lightning 30B-A3B** | coding and agent work, the best Nemotron at it | 80 GB GPUs at full precision, 48 GB ones at FP8, 32 GB ones at 4-bit; a Mac with 48 GB or more |
| **Nemotron 3 Nano 30B-A3B** | general work, reasoning and tools | the same |
| **Nemotron 3 Nano 4B** | small and fast | 8 GB GPUs and laptops |
| **Nemotron 3 Super 120B-A12B** | large reasoning and agent model | GPU servers |
| **Nemotron 3 Ultra 550B-A55B** | NVIDIA's largest open model | several GPU servers together |
| **Nemotron 3 Nano Omni 30B-A3B** | pictures, audio and video (the media model) | vLLM on a 48 GB GPU or more |

They run on vLLM, llama.cpp and Ollama (`nemotron-3-nano`, `nemotron-3.5-lightning`, `nemotron-3-super`). CrowdCode™ starts vLLM with the settings NVIDIA's model cards give: native tool calls, and the model's thinking kept apart from its answer. A Nemotron model thinks before it answers.

- **They need less memory for a long conversation** than other models of their size: most of their layers are Mamba layers, which keep no growing cache. A long context costs little room.
- **Their 4-bit builds are about 20% larger** than other models' (the 30B one is 22 GB), so a 24 GB GPU can't hold one with room to work. CrowdCode™'s score accounts for it.
- **Fine-tuning** (`ccode train`) does not support them yet.
- **Licenses:** Nemotron 3 Nano and Super use NVIDIA's Open Model License; Nemotron 3.5 and Ultra use OpenMDW. Each model's Hugging Face page links its license; read it before commercial use.

### Very large models with AirLLM

AirLLM keeps the model on disk and runs it one layer at a time, so only one layer has to fit on the GPU. In `ccode models`, such a model shows a low score and its speed in seconds per token (`~20 s/tok`), not tokens per second. What that means in practice:

- **Use it for work you don't watch:** an overnight task (`ccode -p "…"`), or `ccode bench` to see how a big model does. A task with AirLLM may run for up to 12 hours (change it with `--max-seconds`). For coding live, a model that fits your GPU is far better.
- **Disk:** the model's download, plus AirLLM's own compressed copy, split by layer, next to it (`.airllm` in the models folder). The first start makes that copy, which can take an hour for a very large model.
- **Speed** is set by your disk. When the compressed copy fits in your computer's memory, it is several times faster.
- **Tool calls** are written as text, which CrowdCode™ reads. This happens by itself.

To use it, pick the model in `ccode models`, or name it: `ccode models use meta-llama/Llama-3.3-70B-Instruct --engine airllm`.

Some models are **gated**: accept their license on huggingface.co first, then set your token in the environment as `HF_TOKEN`. CrowdCode™ never stores it.

Downloads go through Enclawed like everything else. If your policy lists the computers CrowdCode™ may reach, CrowdCode™ asks before adding Hugging Face to it.

## Images, audio and video

If setup finds no NVIDIA GPU on Linux, WSL or Windows, it asks for the path to `nvidia-smi` instead of assuming there is none: it may live outside your PATH (under WSL it is in `/usr/lib/wsl/lib`, which CrowdCode™ also looks in by itself). Setup tries the path you give, and keeps it when it reports your GPU; you can also set `CROWDCODE_NVIDIA_SMI` to it.

Before it lists any model, setup asks whether CrowdCode™ should understand screenshots, photos, voice notes and videos you paste. If you say yes, the list marks the coding models that read pictures themselves ("reads image"), such as Mistral Small 3.1 and Gemma 3 27B. After you pick the coding model, setup adds a second model only for what it cannot read (for a text-only model: pictures, sound and video; Qwen2.5-Omni-7B is a good choice). The second model can run in the same three ways. If you say no, nothing about pasted media is asked again.

## Which computers CrowdCode™ may reach

When a model runs on another computer, setup asks whether to allow it. **Enclawed decides which computers CrowdCode™ may connect to**, from the list setup writes into Enclawed's policy. Once a list exists:

- CrowdCode™ can reach only the computers on it (and this one);
- the agent's own downloads, such as package installs or `git fetch`, are limited to the list too. Setup offers to add the usual code and package hosts (npm, PyPI, GitHub, crates.io, Go modules).

An organization can also set a policy for every user in `/etc/enclawed/policy.json`. A person's own settings can only make it stricter, never looser.

## The files setup writes

| File | What it holds |
|---|---|
| `~/.config/crowdcode/config.json` | Your model servers |
| `~/.config/crowdcode/policy.json` | Enclawed's policy: the computers CrowdCode™ may reach |

On Windows they live in `%APPDATA%\crowdcode`.

## The second factor

Setup offers a second factor, the two-step check Enclawed asks before CrowdCode™ starts and before changes to what it allows:

- **A passkey (recommended):** Enclawed opens a page in your browser and you confirm with Windows Hello, Touch ID or iCloud Keychain, Android, or your phone (by its QR code). Works on Windows, macOS and Linux.
- **A FIDO2 security key (optional):** a YubiKey, Titan or similar, with its PIN. It needs libfido2's tools, which setup offers to install.

Later, in a session: `/factor enroll passkey` or `/factor enroll key` adds one, `/factor remove NAME` removes one, and `/factor on|off` chooses when it is asked. Enclawed asks a factor you have before any change, so only someone who passes it can make one.

## Windows sandbox: shared programs

On Windows, Enclawed runs the agent's commands in a Windows sandbox. Some programs on a PC let every sandbox reach one of their objects (an RPC endpoint of a service running as SYSTEM, a block of shared memory, a signal), and Windows itself does not stop that. Enclawed finds these by itself, with no list of programs, and right after the second factor setup shows one card per program (a program sharing several objects gets one card listing them all):

- a **Block** checkbox (**Block all** when the program shares several objects: one choice covers them all);
- who made it, as far as Windows tells a standard user (its program and publisher, whether it runs as SYSTEM or with administrator rights; "an unnamed program" when Windows does not say), and what it is;
- a risk badge: **can escape the sandbox** (a program with more rights than yours, or anything that runs as code), **can tamper** (a program of yours) or **read only**;
- a few plain sentences: what the program is, what a contained command could do through it, and what blocking does;
- the objects it shares with every sandbox, each with what a sandbox may do with it.

Objects that can escape the sandbox are checked to block; the others are not. Choose **Save**, or **Decide later**.

What blocking does depends on the object. When Windows lets you change who reaches it, Enclawed takes every sandbox's access away only while a contained command runs and puts it back right after (also after a crash), so the program keeps working. When only the program itself (or an administrator) can change that, as for an RPC endpoint, blocking means contained commands do not run while the program shares it: stop or uninstall that program, or allow it. Allowed objects stay reachable, and each run records that.

Enclawed keeps your choices. To change them later, open **Windows sandbox: shared programs** in the menu (or on the app's home page); changing a choice you made before asks for Enclawed's second factor, except to block something you had allowed. When a contained command meets a program no one decided on yet, its question shows the same cards, with **Save and run** and **Don't run**. The terminal setup (`ccode setup`) asks the same as a numbered list, a y/n per object. On macOS and Linux none of this appears.

