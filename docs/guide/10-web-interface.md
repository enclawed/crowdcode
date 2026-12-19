# In your web browser

CrowdCode™ can show its session in your web browser instead of the terminal: the same session, with the same model and the same Enclawed checks, in a page that works on a computer, a tablet or a phone.

```
ccode web
```

CrowdCode™ starts as usual (the model server, Enclawed's launch check if you turned it on) and opens your browser on the session. The terminal it started from only shows the address; you can leave it in the background. Pressing **Ctrl+C** there closes the session.

You don't need the terminal at all: the CrowdCode™ app (**Download and double-click** in *Installing*) opens this page for each project, and everything below works from the page.

## The address and its secret

The address CrowdCode™ prints looks like this:

```
CrowdCode™ in your browser: http://127.0.0.1:41723/?t=Qm9vT2...
```

- **The part after `?t=` is a secret made for this session.** The page trades it for a cookie only this site can read, then removes it from the address bar. Without it the page shows nothing and accepts nothing.
- **Share the address with no one.** Anyone with it can use the session while it runs. A new session makes a new secret.
- **The page answers only on this computer** (`127.0.0.1`), only under its own address, and only to requests from its own page. Phones and other computers connect separately, when you allow them (see **Phones and tablets on your network**).

Options: `--port N` picks the port, `--no-open` only prints the address, `--lan` lets phones on your network connect, and `--project DIR` (or starting in the project folder) picks the project, as for `ccode`.

## When nothing is set up yet

The first time, the page asks setup's questions by itself (see *Setting up your models*). Each one has its answers as buttons, and a field for what you type. When it is done, the session starts.

If the model doesn't start later on, the page says why and offers **Run setup** or **Try again**, instead of closing.

## CrowdCode™'s commands in the page

Everything `ccode` does in a terminal also works from the page. In the menu (☰), under **CrowdCode™**:

| Menu item | Does |
|---|---|
| **Set up the models** | the setup above, again |
| **Models for this computer** | the models that fit, scored (`ccode models`) |
| **Model servers** | what runs, and where (`ccode servers`) |
| **Check everything (doctor)** | what works, and what to do about what doesn't |
| **Benchmark the model** | real coding tasks, scored (`ccode bench`) |
| **Review sessions for training**, **Fine-tune now**, **Fine-tuning rounds** | fine-tuning (see *Fine-tuning*) |
| **Past conversations** | the conversations kept |
| **Install vLLM**, **Install llama.cpp** | a runtime, in CrowdCode™'s own folder |

Or type it: `/ccode models search nemotron`, `/ccode models use Qwen/Qwen3-8B`, `/ccode guide "how do I attach a screenshot?"`. Each command runs in its own card: its output as it comes, its questions with buttons (Yes, No, or one per numbered choice) and a field for anything else, and **Stop**. These are your own commands to CrowdCode™, as in a terminal: what they download or change goes through Enclawed as it does there.

## What the page shows

- **Your messages** on the right, **the model's replies** as formatted text, with a **copy** button on each code block.
- **One card per action** the model takes, with Enclawed's verdict on it: **allowed** (green) or **refused** (red, opened so you see why). Tap a card to see the action's details and its output.
- **Every change to a file as a diff**, with line numbers, added lines in green and removed lines in red.
- **Helpers** started by the model: each helper's actions carry its name, so you can follow them side by side.
- **Notes** from CrowdCode™ and Enclawed in small grey text, and the run receipt at the end of each task.

## Answering Enclawed

When Enclawed asks before something runs, a yellow card shows what the action would do and why Enclawed asks, with buttons:

| Button | What it does |
|---|---|
| **Approve** | runs it this once |
| **Deny** | refuses it |
| **Always in this project** | runs it, and from now on runs what the card's "Always covers" line describes, in this project. Shown only when Enclawed allows remembering this action |
| **Approve + report a bug** | runs it, and prepares a bug report of the question, shown in full before it is filed (as `r` does in the terminal) |

Your answer goes to Enclawed exactly as a typed answer would; Enclawed checks it. When Enclawed's second factor asks for a code (an Enclaweder's code), a blue card asks for it; the code is hidden as you type. A passkey or security key is asked for on the computer CrowdCode™ runs on.

If the page is in the background, your browser can tell you when a question is waiting or a task has finished (allow notifications when it asks).

## Writing to CrowdCode™

- **Enter sends** (on a phone, use the send button; Enter starts a new line). **Shift+Enter** starts a new line on a computer.
- **While a task runs**, what you send waits, shown above the message box; **✕** removes one. **Send now** (or **Ctrl+S**) gives them to the model in the same task, as in the terminal. **Stop** stops the task, and its changes are rolled back.
- **`/` shows the commands** as you type: arrow keys pick one, Tab completes it. Every command of the terminal works here, and their answers appear in the page.
- **`?command`** runs a command of your own. Enclawed decides it and records it, as in the terminal; the box turns yellow when what you type is a command.
- **The menu** (☰) has the common commands, **Report a bug** and **Your bug hunt** (see *Reporting bugs (and climbing the board)*), the microphone to use, and **Close the session**. Points, a new rank or a badge also show briefly at the bottom of the page.

## Adding files in the page

- **The paper clip** adds files: on a phone, also a photo from the camera or the gallery.
- **Drop files** onto the page, or **paste** an image into the message box.

Each file is kept in the session's private folder and added to your message as `@path`, which you can see and edit before sending. When you send it, it goes through Enclawed like any attachment.

## Speaking

The **microphone button** (or **Ctrl+R**) starts and stops recording. Your words are written into the message box, for you to check and send. The page records from the microphone you chose in the menu (or the device's default), and the recording goes to your local model as an audio file: a read Enclawed decides and records, as with `/voice` in the terminal. Your browser asks once for permission to use the microphone.

## Locking the page

The **padlock button** locks the session (Ctrl+Alt+L, `/lock`, and `/lock after N` work too, as in the terminal):

- the page clears the conversation and shows an animated lock screen;
- CrowdCode™ stops sending the session to every page that has it open, and accepts nothing but an unlock;
- **Unlock** asks Enclawed's second factor: type the Enclaweder's code, or answer the passkey or security key on the computer CrowdCode™ runs on;
- after unlocking, the page loads the session again. Tasks keep running while locked.

The lock needs Enclawed's second factor to be set up (see **Locking the screen** in *Safety*).

## Phones and tablets on your network

A phone or tablet on the same network (the same Wi-Fi) can use a session too. Allow it with **Allow phones on this network** in the CrowdCode™ app, or start with `ccode web --lan`.

**On Android, use the CrowdCode™ app** (`CrowdCode-<version>.apk`; see *Installing* › Android). Two ways to pair it with the computer:

- **Scan the code.** On the computer, **Connect a phone** in the menu shows a QR code. In the app, tap **Scan the code on the computer's screen** (or point the phone's camera at it). That's all.
- **Find it on the network.** In the app, tap **Find computers on this network**: computers running CrowdCode™ with phones allowed appear by themselves, as a TV or printer does. Tap yours. The computer's page then shows a 6-digit code: type it in the app. Both screens show a short check (like `7F3A-91C2`): if they differ, something on the network is in between, so don't type the code.

**On an iPhone or iPad, or without the app:** under **Connect a phone**, open **iPhone, or a phone without the app** and scan that code with the camera. The browser warns that the connection is not private, because the computer's certificate is its own rather than a public one: check that the fingerprint it shows starts with the check printed under the code, then continue.

**Paired is not signed in.** Every device then signs in with Enclawed's second factor, as the lock opens: an Enclaweder's code typed on the phone, or a passkey or security key answered on the computer. Enclawed decides it, and records it. So phones can connect only once the second factor is set up (`/factor`).

- The connection is HTTPS with a certificate made on this computer, kept, and pinned by the app: a paired phone keeps working after restarts, and refuses any other computer that pretends to be this one.
- A pairing code is shown only on this computer's screen, lasts 2 minutes and allows 5 tries. A QR code works once, for 10 minutes.
- **Paired devices** in the menu lists them; **Forget** signs one out for good.
- Pairing and managing devices work only from the computer itself, not from a phone.

**If the phone can't find or reach the computer:**

- Both must be on the same network. Guest Wi-Fi often keeps devices apart.
- Allow CrowdCode™ (Node.js) through the computer's firewall for private networks when it asks.
- **WSL:** WSL normally sits behind its own private network, so phones can't reach it. Forward the phone port from Windows to WSL: in PowerShell **as administrator**, with the port the session shows (7443 unless that one was busy):

  ```
  $ip = (wsl hostname -I).Trim().Split(" ")[0]
  netsh interface portproxy add v4tov4 listenport=7443 listenaddress=0.0.0.0 connectport=7443 connectaddress=$ip
  New-NetFirewallRule -DisplayName "CrowdCode phones" -Direction Inbound -Protocol TCP -LocalPort 7443 -Action Allow
  ```

  WSL's address changes when WSL restarts: run the first two lines again then. The phone app's automatic search does not reach through the forwarding, so pair with the QR code. Don't switch WSL to `networkingMode=mirrored` for this: with it, no program in WSL can get the seccomp listener Enclawed's containment needs, so CrowdCode™ can't run commands contained there, and Enclawed asks about or refuses them instead.
