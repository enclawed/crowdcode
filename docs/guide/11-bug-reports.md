# Reporting bugs (and climbing the board)

Found something in CrowdCode™ that does not work as it should? Report it in a minute, from where you are. Each report becomes an issue on CrowdCode™'s public GitHub repository, [github.com/enclawed/crowdcode](https://github.com/enclawed/crowdcode/issues), where it is fixed in the open. Every report earns you points, and every bug that gets confirmed or fixed earns more.

## How to report

| Where | How |
| --- | --- |
| A terminal | `ccode report "what went wrong"` (or just `ccode report`: it asks) |
| In a session | `/report what went wrong` (or just `/report`) |
| In the web page | the menu (☰), **Report a bug** |
| A model server that did not start | press `b` when CrowdCode™ offers it, or later: `ccode report --last-server-error`. In the web page: **Report this as a bug** |
| A question Enclawed should not have asked | `r` at Enclawed's question (in the page: **Approve + report a bug**) |
| A security vulnerability | `ccode report --security` (or `/report --security`): privately by email, see below |

CrowdCode™ asks what went wrong and what you expected, then shows you the whole report.

## What a report contains

- **What happened** and **Expected**: your words. For a model server, the error that stopped it; for Enclawed's question, what it asked, why, and its codes.
- **Environment**: the versions of CrowdCode™, Enclawed and Node.js (and of vLLM and llama.cpp when you use them), your system and processor type, and a one-line summary of your GPU.
- **Logs (redacted)**: the last lines of the relevant log. For a model server, the lines that say why it stopped, then its last lines.
- **Leaderboard**: whether you want to appear on the enclawed.com board (see below).

**Never your code.** A report never contains your project's source code or the contents of your files.

**Redacted before you see it.** Enclawed's data-loss protection removes keys, tokens and passwords. Your home folder becomes `~`, your user name `<user>`, and your computer's name `<host>`.

## You see everything first

The whole report is shown before anything leaves your computer, exactly as it will be filed. Then one key, then Enter:

| Key | What it does |
| --- | --- |
| Enter | send it |
| `t` | change the title |
| `d` | change the description (what happened) |
| `e` | change what you expected |
| `l` | drop log lines: their numbers, such as `3,5-9`, or `all` |
| `r` | remove the error message |
| `x` | edit the whole report in your editor (`$EDITOR`; `ccode report` in a terminal) |
| `c` | cancel: nothing is sent |

The report is also saved on your computer, readable only by you, in `~/.local/state/crowdcode/reports/`, with the issue's address once it is filed.

## How it is sent

- **With the GitHub CLI** (`gh`, installed and signed in with `gh auth login`): CrowdCode™ files the issue for you and shows its address. It is filed under your GitHub name.
- **Without it:** CrowdCode™ prints a link that opens GitHub's new-issue page with everything filled in. On a computer with a desktop, it opens in your browser. Over SSH (a DGX Spark, for instance), click the link or copy it to the browser on your own computer; press **Submit new issue** there. Then paste the issue's address back into CrowdCode™ for your points (or later: `ccode bugs claim ADDRESS`).

When your organization's Enclawed policy does not allow CrowdCode™ to reach GitHub, the link is used: you file it yourself in your browser.

## Security vulnerabilities: privately

A security vulnerability is never filed as a public issue. `ccode report --security` prepares the same report as an email to **security@enclawed.com**, as a draft in your own mail program: read it and press Send there. Where no mail program can open (over SSH), CrowdCode™ prints the address and saves the report for you to send.

General feedback (ideas, questions, praise) is welcome too, by email to **support@enclawed.com**.

CrowdCode™'s model has no way to send email or file reports: only you can.

## Points, ranks, streaks and badges

| You get | Points |
| --- | --- |
| A report filed | +10 |
| Your first report of the day (the streak bonus) | +5 |
| The report confirmed (labelled "confirmed") | +50 |
| The bug fixed (closed as completed, or labelled "fixed" or "released") | +100 (a fixed bug counts as confirmed too) |
| A duplicate | the +10 only |
| Not a bug ("invalid") | 0 for that report, and nothing taken away |

**Ranks:** Scout (0 points), Tracker (50), Hunter (150), Ranger (400), Sentinel (1000), Legend (2500).

**Streak:** the days in a row on which you filed a report. It keeps going if your last report was today or yesterday.

**Badges:** First Report, First Confirmed, Spark Tamer (a confirmed bug on a DGX Spark), Night Owl (a report filed between midnight and 5 am), Streak 3, Streak 7, Ten Reports, and Squasher (5 of your bugs fixed).

Filing a report, a new rank, and a bug of yours confirmed or fixed are celebrated with a short animation (any key skips it; none when the output is not a terminal, or with `CROWDCODE_NO_ANIMATION=1`; no colors with `NO_COLOR`). Otherwise it is one line, such as:

```
+10 points · Tracker · 3-day streak · 40 to Hunter
```

`ccode bugs` (or `/bugs`, or `ccode report --stats`) shows your points, your rank with a bar to the next one, your streak, your badges, and each report with its status.

**How CrowdCode™ learns what became of your reports.** When a session starts, at most once every 6 hours, it asks GitHub's public API about the reports filed from this computer, in the background (no account, nothing sent but the issue numbers; it never slows the session). The news shows before your next prompt. `ccode bugs sync` asks now. When GitHub's limit for such requests is reached, it simply tries again later.

## The bug hunters board

The first time you report, CrowdCode™ asks once:

```
Show your GitHub name on the enclawed.com bug hunters board? [y/N]
```

Your answer is kept, and written into every report as the line "show me on the enclawed.com leaderboard: yes" (or no). With yes, the [bug hunters board](https://enclawed.com/crowdcode/bug-hunters) lists you by your GitHub name: your rank, points, reports, and how many were confirmed and fixed. With no, your reports count the same on your computer, and you are not listed. The board lists the person who filed the issue on GitHub; your most recent answer decides.

Opted-in reporters of the bugs fixed in a release are also thanked by name in its release notes.
