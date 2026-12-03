# Releasing Enclawed CrowdCode™

Where it is distributed:

- **Private source**: the private repository (`origin`), with the full history.
- **Public source**: github.com/enclawed/crowdcode, which holds parentless `Snapshot <date>` commits only, made by `scripts/publish-public.sh` from a commit already pushed to `origin`. Tags on the public mirror are permanent and are never removed.
- **npm (public)**: the package `enclawed-crowdcode` (binary `crowdcode`). It ships only the runtime files (`bin/crowdcode.mjs`, `src/`, `LICENSE`, `README.md`, `DESIGN.md`).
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
