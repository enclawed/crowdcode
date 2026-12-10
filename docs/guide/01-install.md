# Installing CrowdCode™

CrowdCode™ is a coding agent that runs on AI models you host yourself: on your own computer, on another computer you own, or on a server you trust. Every action it takes on your files and your machine is checked first by Enclawed.

## The quickest way, by computer

| Your computer | Do this |
|---|---|
| A Windows, Mac or Linux desktop | Download the app for it (below, **Download and double-click**). It brings everything it needs, Node.js included: nothing to install first. |
| A Linux machine you reach through SSH (a DGX Spark, a GPU server, a cloud machine), or any Mac or Linux terminal | `curl -fsSL https://enclawed.com/crowdcode/install.sh \| bash`, then `ccode setup`. Nothing to install first: without Node.js 22, the installer offers to install one for CrowdCode™ only (from nodejs.org, checksum-verified, no `sudo`). Everything happens in the terminal. |
| You prefer npm | Steps 1 and 2 below. |

## Step 1: Node.js 22 or newer

Skip this step if you use the downloadable app or the web installer (it installs Node.js for you, without administrator rights). Check what you have with `node -v`: it must print `v22` or higher (`v24` works too). Many systems ship an older one (Ubuntu 24.04 and DGX OS have Node.js 18), and CrowdCode™ refuses it with this message instead of starting.

**Without administrator rights (any Linux, DGX OS, WSL or macOS; no `sudo`):** [nvm](https://github.com/nvm-sh/nvm) installs Node.js into your home folder:

```
curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.41.0/install.sh | bash
. ~/.nvm/nvm.sh
nvm install 22
```

New terminals find it by themselves. npm then installs into your home folder too, so `npm install -g` needs no `sudo` either.

**With administrator rights,** through your system's packages instead:

- **Ubuntu, Debian, DGX OS (DGX Spark), WSL:**

  ```
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
  ```

- **Fedora, RHEL, Rocky:**

  ```
  curl -fsSL https://rpm.nodesource.com/setup_22.x | sudo bash -
  sudo dnf install -y nodejs
  ```

- **macOS:** `brew install node@22` (with [Homebrew](https://brew.sh)), or the installer from [nodejs.org](https://nodejs.org).
- **Windows:** the installer from [nodejs.org](https://nodejs.org) (the LTS version), or `winget install OpenJS.NodeJS.LTS` (both install for your user, without administrator rights, when you choose so).

Then check again with `node -v`, and open a new terminal if it still shows the old version.

## Step 2: install CrowdCode™ and choose your model

```
npm install -g enclawed-crowdcode
ccode setup
```

`ccode setup` finds your GPU and memory, shows the models that run well on this computer, and installs the program that runs them (vLLM, llama.cpp or Ollama) in CrowdCode™'s own folder when you say yes. `ccode doctor` checks everything afterwards and says what to fix.

If `npm install -g` fails with `EACCES` (permission denied), your npm installs into a system folder, which needs administrator rights. Don't use `sudo` for it: install Node.js with nvm (above), use the web installer (no `sudo`), or point npm to your home folder once: `npm config set prefix ~/.npm-global`, add `~/.npm-global/bin` to your PATH, and run the install again.

## What else you may want

- **A model server**, or a computer that can run one. For the full experience: an NVIDIA GPU with enough memory for the model (a 32-billion-parameter coding model needs about 40 GB with FP8). A DGX Spark (GB10, 128 GB of memory shared with the processor) runs the large ones. The setup step helps you choose.
- **Linux or WSL for the full feature set.** On macOS, plain Windows, Android and iOS/iPadOS, CrowdCode™ runs and Enclawed decides every action. But Enclawed cannot run commands contained there yet, so it asks you about, or refuses, the tests, builds and scripts it would otherwise run contained. `ccode doctor` shows what Enclawed says about your computer.
- **Optional, for speaking to CrowdCode™:** a recording program (on Linux and WSL `sudo apt install pulseaudio-utils`; on macOS and Windows `ffmpeg`) and a model that hears audio. See [While it works](04-while-it-works.md#speaking-instead-of-typing).
- **Optional, for a second factor on your own actions:** a FIDO2 security key, or this computer's passkey (Windows Hello, Touch ID), enrolled with `enclawed auth enroll`. Through SSH (a DGX Spark, a server), where neither can be used, an authenticator app's code works in the terminal alone: `enclawed auth enroll --totp --label phone` draws a QR code to scan with Google or Microsoft Authenticator, 1Password or Authy. See [Safety and undo](07-safety.md#a-second-factor-for-your-own-actions).
- **The programs your tests use, installed system-wide** (Linux). Contained commands find programs only in the system folders: `/usr/local/bin`, `/usr/bin`, `/bin`, `/usr/sbin` and `/sbin`. A Node.js or Python that only nvm, pyenv or conda installed, in your home folder, isn't there. Install one through your package manager too, or link it into `/usr/local/bin`. Otherwise the contained run uses another version, or can't find the program.

## All the ways to install

### Download and double-click (no terminal)

Download one file for your computer, open it, and the rest happens in your web browser: a page shows the license, installs CrowdCode™ (about 1.4 GB, a few minutes, with its progress shown), then lists your projects. **Open a folder…** opens a project in a new browser tab. You need no Node.js and no terminal: the app gets its own Node.js from nodejs.org and uses it only if its fingerprint matches the one built into the download.

| Your computer | Download | What you see |
|---|---|---|
| Windows 10 or 11 | `CrowdCode-Setup-<version>-windows-x64.exe` (or `-arm64.exe` on an ARM PC) | Double-click it. CrowdCode™ adds itself to the Start menu and to Settings › Apps, then opens the browser. |
| macOS 12 or newer | `CrowdCode-<version>-macos.dmg` (Apple silicon and Intel; or the same app as `-macos.zip`) | Double-click the DMG and drag `CrowdCode` onto **Applications** in the window that opens, then open it from Applications. (With the zip: double-click it and move `CrowdCode` to Applications.) |
| Ubuntu, Debian, Linux Mint, DGX OS | `crowdcode_<version>_amd64.deb` (or `_arm64.deb` on ARM: DGX Spark, Raspberry Pi) | Double-click it: the Software app opens; click **Install**. Then start **CrowdCode™** from your applications. |

The downloads are not yet signed by Microsoft or Apple, so the first time your computer warns you. To get past it with clicks only:

- **Windows (SmartScreen, "Windows protected your PC"):** click **More info**, then **Run anyway**.
- **macOS 15 ("Apple could not verify … is free of malware"):** click **Done**. Open **System Settings › Privacy & Security**, scroll down to the message that `CrowdCode` was blocked, click **Open Anyway**, then **Open Anyway** again and confirm with your password or Touch ID.
- **macOS 12, 13 and 14:** in Finder, right-click (or Control-click) `CrowdCode` and choose **Open**, then **Open** again.
- **Linux:** if the Software app says the package is from an unknown source, click **Install** anyway. Without a Software app: `sudo apt install ./crowdcode_<version>_amd64.deb`.

On the home page:

- **Recent projects** open again with one click. **Allow phones on this network** lets a phone or tablet on the same Wi-Fi open that project's page too, after signing in.
- **Update to …** appears when a newer CrowdCode™ is out. Projects already open keep their version until you close and open them again.
- **Quit** closes CrowdCode™ and its open projects. It also quits by itself after 30 minutes with no project open and no page open.
- **Uninstall** removes CrowdCode™ and its folder. Your projects, settings and history stay. On macOS, then drag `CrowdCode` from Applications to the Trash; on Linux, remove **CrowdCode™** in the Software app. On Windows you can also uninstall from Settings › Apps.

The app keeps everything in its own folder, apart from the installers below: `%LOCALAPPDATA%\CrowdCode` on Windows, `~/Library/Application Support/CrowdCode` on macOS, `~/.local/share/crowdcode-app` on Linux. Its log is `launcher.log` there. The `ccode` command is not added to your terminal; install with npm too if you want it (the app removes that copy only when it is older than the app's).

### With npm (any system with Node.js 22: Step 1 above)

```
npm install -g enclawed-crowdcode
```

When it finishes, CrowdCode™ shows its logo, the version it installed, and a few checks, each with what to do when something is missing:

```
  Enclawed CrowdCode™ 1.0.3 installed successfully

  ✓ Node.js 22.22.1
  ✓ Enclawed engine 2.0.17 loads
  ✓ Enclawed can run commands contained on this system
  ✓ the commands ccode and crowdcode are in ~/.npm-global/bin
```

- **✗ marks a must-have** (Node.js 22 or newer, the Enclawed engine loading). The install then fails, with the reason and the fix, and nothing is left half-installed.
- **! marks a note:** CrowdCode™ is installed, but something needs your attention. For example, npm's command folder is not on your PATH, or another `ccode` comes first on it (an earlier install by the installer below). Each note says what to do.

### Linux, macOS and WSL: the installer

From the web (it installs the newest CrowdCode™ from npm; read it first at [enclawed.com/crowdcode/install.sh](https://enclawed.com/crowdcode/install.sh) if you like):

```
curl -fsSL https://enclawed.com/crowdcode/install.sh | bash
```

Or from a CrowdCode™ folder:

```
bash scripts/install.sh
```

The installer:

1. checks Node.js and npm. Without Node.js 22 or newer, it offers to install Node.js 22 for CrowdCode™ only: the official build from nodejs.org, checked against the SHA-256 written in the installer, in `~/.local/share/crowdcode/node`, without `sudo`, leaving your system's Node.js as it is. If you say no, it stops and says how to install Node.js 22 yourself;
2. installs CrowdCode™ into `~/.local/share/crowdcode` (no `sudo`);
3. creates the commands **`ccode`** and `crowdcode` in `~/.local/bin`;
4. offers to add `~/.local/bin` to your PATH;
5. offers to run `ccode setup`, which asks where your models run.

Useful options: `--yes` (no questions), `--check` (show what would happen, change nothing), `--from FILE` (install from a package file).

### Windows

In PowerShell:

```
powershell -ExecutionPolicy Bypass -File scripts\install.ps1
```

It installs into `%LOCALAPPDATA%\Programs\CrowdCode`, creates `ccode.cmd` and `crowdcode.cmd`, and adds them to your user PATH. For the full experience on Windows, install inside WSL instead.

### Android

**The CrowdCode™ app** (`CrowdCode-<version>.apk`) uses CrowdCode™ running on one of your computers, from the phone: the same page, made for a phone, with the microphone and the camera. Download the APK on the phone and open it; Android asks to allow installing from your browser (or Files app) once: allow it, then **Install**. Then pair it with the computer (see **Phones and tablets on your network** in *In your web browser*). The app talks only to the computers you paired, and only to the certificate each one showed when you paired it.

To run CrowdCode™ on the phone itself instead, it runs in [Termux](https://termux.dev), a Linux terminal app for Android. Install Termux from F-Droid or GitHub (the Google Play version is outdated), then:

```
pkg install nodejs-lts git openssh
git clone <your CrowdCode™ folder's address> crowdcode
bash crowdcode/scripts/install.sh
```

- **Models:** a phone can run a small model itself (`pkg install llama-cpp` or `pkg install ollama`; `ccode setup` then shows the models that fit). For a large model, pick "On another computer I can log in to with SSH" or "On a server that is already running" in `ccode setup`.
- **Pasting:** install the Termux:API app and `pkg install termux-api` to paste copied text. To attach a screenshot, run `termux-setup-storage` once, then attach it by its path, for example `@~/storage/shared/Pictures/Screenshots/shot.png`.
- **Contained commands:** Android has none of the namespaces Enclawed's containment needs, so Enclawed asks you about, or refuses, the tests and builds it would run contained on Linux.

### iPhone and iPad (iOS and iPadOS)

**From the browser, with CrowdCode™ on one of your computers (simplest):** allow phones there, and scan the browser code under **Connect a phone** (see **Phones and tablets on your network** in *In your web browser*). Add the page to the Home Screen from Safari's share menu.

To run CrowdCode™ itself from the iPhone or iPad: iOS and iPadOS let no app run Node.js directly. Two ways work:

1. **From the iPhone or iPad, on a computer (recommended).** Install CrowdCode™ on a Linux computer (or WSL) and log in to it with an SSH app such as Blink Shell, Termius or a-Shell's `ssh`. CrowdCode™ runs there with everything, containment included; the iPhone or iPad is its screen and keyboard. `mosh` keeps the session through network changes and sleep.
2. **On the device, in [iSH](https://ish.app).** iSH runs Alpine Linux by emulating an x86 processor, so it works but is slow, and models must run on another computer (`ccode setup`: SSH or a server address). In iSH, use Alpine 3.21 or newer (it has Node.js 22 and 24), then:

   ```
   apk add nodejs npm git bash openssh-client
   git clone <your CrowdCode™ folder's address> crowdcode
   bash crowdcode/scripts/install.sh
   ```

   Pasting copied text works through iSH's `/dev/clipboard`; attach screenshots by their path. As on Android, Enclawed asks about or refuses what it would run contained.

## Check it works

```
ccode --version
```

Open a new terminal first if the installer just added the PATH line.

## Update

- **Installed with npm:** `npm install -g enclawed-crowdcode` again.
- **Installed with the installer:** run it again from the newer CrowdCode™ folder (or package file). The commands switch to the new version, and the earlier versions are removed.
- **The desktop app** updates itself: **Update** in its page installs the new version and removes the earlier one.

**Every installer leaves one CrowdCode™.** Once the new version is in place and has passed its checks, each way of installing removes the older copies the other ways left, so the `ccode` you run is the one you just installed. Your settings and history are shared and are always kept.

| You install with | It removes |
|---|---|
| `npm install -g enclawed-crowdcode` | the installer script's copy (its `ccode` and `crowdcode` commands and its folder) |
| the installer script (`install.sh`, `install.ps1`) | its own earlier versions, and the copy from `npm install -g` (unless that one is newer) |
| the desktop app | its own earlier versions, and the copies from npm and the installer script when they are older. The same version stays, because the app adds no `ccode` command to your terminal |

The old copy goes only after the new one works, so a failed download never leaves you without CrowdCode™. A copy that a running session was started from stays until the next install, and the install report says so. Only CrowdCode™'s own files are removed: commands without the installer's mark, and folders holding anything else, stay. A newer copy is never removed. There is no setting to keep an older copy: CrowdCode™ is a security product, and an old copy is one without the latest fixes.

## Uninstall

```
bash scripts/install.sh uninstall
```

On Windows: `install.ps1 -Uninstall`. Your settings (`~/.config/crowdcode`) and history (`~/.local/state/crowdcode`) are kept; delete those folders yourself if you want them gone.
