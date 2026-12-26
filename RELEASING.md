# Releasing Enclawed CrowdCode™

Where it is distributed:

- **Private source**: the private repository (`origin`), with the full history.
- **Public source**: github.com/enclawed/crowdcode, which holds parentless `Snapshot <date>` commits only, made by `scripts/publish-public.sh` from a commit already pushed to `origin`. Tags on the public mirror are permanent and are never removed.
- **npm (public)**: the package `enclawed-crowdcode` (binary `crowdcode`). It ships only the runtime files (`bin/crowdcode.mjs`, `src/`, `framework/` (Enclawed's framework, built by `scripts/build-framework.mjs` from enclawed-oss at the pinned version; set `ENCLAWED_OSS_DIR`), `LICENSE`, `README.md`, `DESIGN.md`).
- **Private builds**: `npm pack` tarballs only; never a source checkout.

Who runs what: the public npm publish and `scripts/publish-public.sh` (without `--check`) are run by the owner only. Anyone can run the gates.

CrowdCode™ always uses the newest Enclawed release. When one comes out: `npm install --save-exact enclawed@latest`, then `npm test` and `npm run gates`, and record the gate results in DESIGN.md section 9. A release with an older Enclawed is refused.

**Automatic (CI):** pushing a version bump to `main` releases it to npm after the whole CI passes, with the tag and a GitHub release (`.github/workflows/release.yml`; DESIGN.md section 12). One-time setup on npmjs.com: add this repository and `release.yml` as a trusted publisher of `enclawed-crowdcode`; or add an npm automation token as the repository secret `NPM_TOKEN`. The first publish of a new package name needs the token (trusted publishing is set on an existing package). The public mirror is still made by the owner, as below.

Steps (by hand):

1. Commit and push to `origin`.
2. `scripts/publish-public.sh --check`: every gate (mirror URLs, a clean tree pushed to origin, Enclawed at npm's newest release (pinned exactly, installed), sensitive file names, secret-shaped text and hardware-internals text with enclawed-oss's checkers, private content, the npm file list, `npm test`, and `npm audit` at zero vulnerabilities, full and production trees), with nothing pushed.
3. Owner: `scripts/publish-public.sh` to replace the public mirror's `main` with one snapshot of HEAD.
4. Owner: `npm publish` from the same commit (after `npm pack --dry-run` shows the runtime files only).
5. Private builds: `npm pack` at that commit; deliver the tarball.

## Bug reports, the bug hunters board and credits

`ccode report` (src/bug-report.mjs) files bugs as issues on the public repository enclawed/crowdcode, with the labels `bug` and `from-crowdcode`, and `dgx-spark` when the reporter's GPU is a GB10. Security reports never go there: they go by email to security@enclawed.com.

One-time setup on github.com/enclawed/crowdcode (owner):

1. Create the labels (Issues › Labels): `bug`, `from-crowdcode`, `dgx-spark`, `confirmed`, `fixed`, `duplicate`, `invalid`. Until they exist, `gh issue create` is retried without labels, and a prefilled link carries them only for people who may label issues.
2. Publish the issue templates with the next public snapshot: `.github/ISSUE_TEMPLATE/bug_report.yml` (the issue form, the same sections `ccode report` writes, with the leaderboard checkbox), `.github/ISSUE_TEMPLATE/config.yml` (the security link; blank issues allowed) and `.github/SECURITY.md`. `scripts/publish-public.sh` keeps them (it removes only `.github/workflows` and `.github/dependabot.yml`); they are not in the npm package.

How triage scores (src/bug-hunt.mjs; the reporter's CrowdCode™ reads the issue from GitHub's public API at most every 6 hours): label `confirmed` (or `bug-confirmed`) for +50; close as completed, or label `fixed` or `released`, for +100; `duplicate` keeps the reporter's +10 only; `invalid` (or `not-a-bug`) gives 0 for that issue, without a penalty. Closing as "not planned" gives nothing more.

The board on the website (`/crowdcode/bug-hunters`):

1. `node scripts/build-leaderboard.mjs` reads every issue (set `GITHUB_TOKEN` for a higher rate limit; read-only, public data) and writes `dist/leaderboard/leaderboard.json` and `leaderboard.html`. Only reporters who said yes are listed, by their GitHub name.
2. `node scripts/build-site.mjs --deploy PATH/TO/website` makes `crowdcode/bug-hunters.html` from that JSON (without it: a "be the first" page), then publish the site as usual.

Credits in the release notes: `node scripts/build-leaderboard.mjs --credits 1.0.13` prints the opted-in reporters of the bugs fixed between the previous version's tag and this one's (now, before it is tagged), as a line to paste into the CHANGELOG and the GitHub release.
