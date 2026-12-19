# Working with CrowdCode™

Open a terminal in your project folder and type:

```
ccode
```

If your models are set to start with CrowdCode™, you see them warming up first. A 32B model takes a minute or two. Then the logo, a joke from the crowd, and the prompt:

```
╭─● ● ●─[ CrowdCode™ ]─[ my-project ]─[ Qwen2.5-Coder-32B-Instruct ]
╰─❯
```

Type what you want done, in plain words: "make the failing test pass", "add a --verbose flag", "explain what this module does".

## What you see while it works

- The model's answer, formatted (headings, lists, code).
- One line for each action, such as reading a file, editing one or running the tests, with **Enclawed's decision** under it.
- Each **edit as a colored diff** with line numbers.
- After each task, a **status line**: the model, how many tokens were used, how full its memory (context) is, and what happened in this session.
- **The input line stays** at the bottom: type (or speak) your next message while the model works. Enter queues it, Ctrl+S sends it now. See [While it works](04-while-it-works.md).

## When Enclawed asks you

Most actions never ask. Edits keep history, tests and builds run contained, and reading is safe. When something can neither be undone nor checked, Enclawed shows what it would do and why, then waits for one key and Enter:

| Key | What it does |
| --- | --- |
| Enter | approve, this once |
| `d` | deny: nothing runs, and the model is told why |
| `a` | always approve this command in this project (shown only when Enclawed allows it) |
| `r` | approve, and report the question as a bug: one Enclawed should not have asked |

Only a key pressed after the question appears counts: anything you typed before it stays queued as a message, and text you were typing is set aside and comes back afterwards. Anything else you type denies. Typing Enclawed's own word and code, as earlier versions asked, still works.

**Reporting a question (`r`).** The call runs, and CrowdCode™ prepares a bug report of what Enclawed asked, why, and its codes (never your files' contents), with your versions and system. It shows you the whole report first; you can change it or cancel, and it goes as a GitHub issue only when you press Enter. See *Reporting bugs (and climbing the board)*.

**"Always" (`a`).** It allows that command from now on in this project, for example a `pytest -m …` you run often. The prompt says exactly what "always" covers, as Enclawed words it: the same command with the same words, run in the same folder. A changed word, or a variable put in front of it, is a new question. Some commands can only be allowed once (the prompt says why), such as a line that reads what another part of it wrote.

- `/approvals` (or `ccode approvals`) lists your "always" answers.
- `/approvals forget ID` removes one, and `/approvals forget all` removes this project's.
- Each "always" answer, and each time one is used, is written to Enclawed's audit log.
- "Always" answers apply in sessions where you could have been asked. In `ccode -p` runs, nobody is there to ask, so what asks is refused as before.

**Tip:** if your message names an operation, for example "delete the branch old-feature", Enclawed takes that as your approval for exactly that operation, in this turn only.

## Commands in a session

| Command | What it does |
|---|---|
| `/help` | Lists the commands |
| `/undo` | Puts back the files the last task changed (never a file you edited since) |
| `/model` | Open models scored for this computer; `/model 3` or `/model ORG/NAME` switches (the conversation stays) |
| `/model search NAME` | Finds any model on Hugging Face, scored the same way |
| `/approvals` | Your "always" answers in this project; `/approvals forget ID` removes one |
| `/compact` | Summarizes the earlier conversation to free the model's context |
| `/receipt` | Shows and checks the last task's run receipt |
| `/status` | The status line, now |
| `/clear` | Starts a fresh conversation (your files stay as they are) |
| `/paste` | Pastes a screenshot or copied files (also Ctrl+V or Alt+V) |
| `/voice` | Starts and stops recording your voice (also Ctrl+R); the words go into the input line |
| `/mic` | Lists the microphones; `/mic 2` picks one, `/mic default` uses the system's |
| `/factor` | Enclawed's second factor: what is enrolled, and which of your actions need it; `/factor on commands`, `/factor off undo`, `/factor on all` |
| `/guide question` | Answers a question about CrowdCode™ from this guide |
| `/exit` | Closes CrowdCode™ (also Ctrl+D) |
| `?command` | Runs a shell command yourself, for example `?git log --oneline -5` (see [While it works](04-while-it-works.md)) |

**Ctrl+C** stops the current task, and the task is rolled back. At the prompt, it closes CrowdCode™.

**Everything goes through Enclawed**, what you do as well as what the model does: see [Safety and undo](07-safety.md).

## Long conversations

A model can only keep so much in mind at once: its **context**. The status line shows how full it is.

When the context nears full, CrowdCode™ makes room on its own:

1. It first shortens old file contents and command output. The model can read them again if it needs to.
2. If that isn't enough, it asks the model to summarize the earlier part of the conversation, and keeps the recent part as it was.

It says so when it happens. You can also do it yourself with `/compact`. Enclawed's rules are never shortened.

## Your instructions for every task

Put standing instructions in a `CROWDCODE.md` file at the top of your project, for example "use tabs", "tests live in spec/" or "never touch the vendor folder". CrowdCode™ also reads `AGENTS.md` if there's no `CROWDCODE.md`. Instructions for all your projects go in `~/.config/crowdcode/CROWDCODE.md`.

The model follows them unless they conflict with Enclawed's decisions.

## Finding code

The model searches your project with `list_files` and `search`. Neither changes anything, so Enclawed rarely needs to ask about them. Both skip `.git`, `node_modules`, build output and virtual environments.

## Looking things up on the web

The model can search the web (`web_search`) and read pages (`web_fetch`), for documentation, error messages or a library's changelog. Every search and every page goes through Enclawed first, like any other action.

What loads without asking:

- a search (the query goes to CrowdCode™'s search provider);
- a result of a search, and a link on a page the model already read;
- a redirect a site answers with;
- a web address you wrote in your own message;
- a plain address the model writes itself: no `?` query, no user name, and a short path of ordinary words, such as `https://docs.python.org/3/library/http.html`.

Each page the model opens starts with why: "Opened because: search result 2 for …", "a link on …", "an address you wrote" or "an address the model wrote itself".

What Enclawed asks you about: an address the model put together itself with a query string (`?id=...&key=...`) or a long or unusual path, because that is how data could leave your computer in the address. With an organization's enforced list of allowed hosts (`allowedHosts` in Enclawed's policy), only those hosts are reached, whatever the address.

Only public sites are reached. CrowdCode™ refuses `localhost` and names like `*.local`, `*.internal` or `*.home.arpa`, and any host whose address is on your network (`10.x`, `192.168.x`, `127.x`, cloud metadata at `169.254.169.254`, and their IPv6 forms); it connects to the address it checked, so a name cannot switch to a local address in between. No cookies or passwords are sent. A page is read as text (HTML, JSON, plain text), at most 5 MB, 20,000 characters per call (the model asks for the next part of a long page); PDFs, images and other files are not read.

### Where searches go

Searches go from your computer straight to DuckDuckGo. When DuckDuckGo refuses an automated search (it often answers scripts with a bot check), CrowdCode™ uses its own search, all on your computer, with no key, no account and nothing in between:

- **The sites your question names.** For a question about something named (a company, a person, a product), the websites come from the domains you write, Wikidata's official websites and the public Certificate Transparency logs; for a name none of them know, the usual endings are tried, and a guessed domain counts only when its own page names what you asked about (parked and for-sale domains never do). How-to, error and topic questions skip this.
- **Pages read before.** Every page the model reads, and a short, polite crawl of each site found (its about, company, product, team and news pages, at most 8), go into a full-text index in `~/.local/state/crowdcode/search/`, searched with every query. It grows as you use it.
- **Open indexes:** Mwmbl (a non-profit, open-source web index), and the public search of Wikipedia, GitHub (repositories), Stack Overflow and npm, all at once.

`web_search` reads its best results itself and ends in a summary for your question: what was found (with sources), what was not, and what you could do next.

CrowdCode™'s crawler says who it is (`CrowdCode/VERSION`), never pretends to be a browser, follows each site's robots.txt, and reads at most one page a second per site. Only the query goes to the search sites (and, like any web server, they see your IP address), never anything else from your session or your project.

If none of them answers, `web_search` says why for each one, and the model can still read a site's own search page with `web_fetch`.

Optionally, a SearXNG instance (yours, or a public one that allows JSON results; it must be on a public address and have `json` in its `search.formats` setting) replaces all of the above, in `~/.config/crowdcode/config.json`:

```
{
  "web": { "search": { "provider": "searxng", "url": "https://searx.example/search" } }
}
```

Keep your `servers` list next to `web` in the same file. `"provider": "duckduckgo"` is the default. There is no `ccode config` command: edit the file, then start a new session.

With an organization's enforced list of allowed hosts, a search site whose host is not on it is skipped (`html.duckduckgo.com`, `en.wikipedia.org`, `api.github.com`, `api.stackexchange.com`, `registry.npmjs.org`); for SearXNG, its host must be on it, or searches are refused.

## Picking up where you left off

```
ccode --continue
```

This continues the last conversation in this project. `ccode conversations` lists them all, and `ccode --resume ID` picks one.

## Keeping changes only when tests pass

```
ccode -p "make the failing test pass" --verify-cmd "npm test"
```

With `--verify-cmd`, the changes are kept only if your command succeeds and nothing was refused; otherwise everything is rolled back. `-p` runs one task without a person, and anything that would need your answer is refused.

## Several sessions at once

You can run CrowdCode™ in several projects, or several times in one, at the same time: in terminals, in the browser, or both.

**They share the model.** The first session to need a model server starts it; every other session that uses the same server finds it running and uses it too, without loading a second copy. Two sessions opening at the same moment still start it only once. The server stops when the last session using it closes, and `/model` does not switch the model while another session is using it.

**They know each other by easy names.** Each session gets a name like `gorilla6 [3fa9c2]` when it starts, and says it: a species (from 512 animals, plants and fungi) and a digit. Both come from the session's own key (a fresh one each time it starts), so the name always belongs to that session and no other; the hex digits tell apart the rare two sessions with the same name.

- `/sessions` shows this session's name and the others running on this computer, with their projects.
- `/send NAME message` sends a message to one of them, for example `/send gorilla6 the API now takes { retries: 3 }`. Use `gorilla6 [3fa9c2]` when two share a name.
- `ccode sessions` lists them from any terminal.

**What a message can do.** A message appears in the receiving session at once, as plain text. The model there learns that it arrived and reads it with its `read_messages` tool, which Enclawed decides and cleans like any other tool result. It is treated as information from another session, never as your own words, and a message never starts a task by itself: the receiving session acts only when its person gives it a task. The model can also list sessions and send messages itself (`list_sessions`, `send_message`); Enclawed asks you before each message it sends, and with no person to ask (`ccode -p`) it is refused.

**How it is protected.** Each message is signed by the sender's key and checked by the receiver: from a running session, for this session, recent, not seen before, at most 64 KB. Sessions find each other through owner-only files in `~/.local/state/crowdcode/peers/` and talk over owner-only local sockets; other users of the computer can neither see nor reach them. Messages sent and received are recorded in Enclawed's audit log.

## Projects in OneDrive, iCloud Drive, Dropbox or Google Drive

Before each task, CrowdCode™ reads every file of the project, to record exactly what the task changed. In a folder that your cloud storage keeps "online only", that makes it download every file, and a file that does not come down in time stops the task with an error like `ETIMEDOUT: connection timed out, read`. CrowdCode™ tries such a file again a few times, says which file it was, and warns when a session opens a project in cloud storage.

The fix: make the project folder always available on the computer. On a Mac, in Finder, right-click the folder and choose **Always Keep on This Device** (iCloud Drive: **Keep Downloaded**); on Windows, in File Explorer, right-click it and choose **Always keep on this device**. Wait for the download to finish, then run the task again. Or keep the project in a folder outside cloud storage, and use git to back it up.

## The startup jokes

Every start shows a joke or a surprising fact from the crowd. There are over 300 built in. Add your own, one per line, in `~/.config/crowdcode/quips.txt`.
