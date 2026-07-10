# md2confluence

Node.js rewrite of the original GitHub-Action bash/perl/pandoc pipeline
(since removed from this repo).
Converts a Markdown file into a Confluence page body ready for the Atlassian
MCP — by default **Confluence HTML+** for `contentFormat: "html"`, with
mermaid fences emitted as `mermaid-cloud` macros for the **Mermaid Diagrams
for Confluence** app.

Built on the [unified](https://unifiedjs.com/) ecosystem
(remark-parse → remark-gfm → remark-rehype → rehype-stringify) — the code-fence
and mermaid handling happens on the markdown AST instead of perl regexes over
pandoc HTML. Used by the `publish-confluence` skill
(`.claude/skills/publish-confluence/SKILL.md`), which wires the output to the
Atlassian MCP.

## How the pieces fit (APM / agentskills.io convention)

This directory is the **development home** of the converter: source
(`convert.js`), tests, `package-lock.json`, and audit trail. What other teams
consume is the **skill package** `.apm/skills/publish-confluence/` (the APM
producer location). The package is fully
self-contained per the [agentskills.io](https://agentskills.io) standard that
[Microsoft APM](https://microsoft.github.io/apm/) distributes — note the full
publish flow has an upstream dependency on Atlassian shipping MCP attachment
upload ([details in the root README](../README.md)):

- `SKILL.md` — the guardrailed publish flow (convert → local diff → MCP
  publish → verify → frontmatter write-back)
- `convert.mjs` — this converter bundled by esbuild into a single file with
  **zero runtime dependencies**; consumers need Node ≥ 18 and never run
  `npm install` (skill runtimes and APM copy files, they don't run installs)

Consuming teams install it with `apm install <owner>/<repo>/publish-confluence`
(APM locks the resolved commit in `apm.lock.yaml` and deploys to
`.agents/skills/` / `.claude/skills/` for their agent runtime), or by copying
the skill folder verbatim.

Development loop: change `convert.js` here → `npm test` (source) →
`npm run test:bundle` (rebuilds `convert.mjs` into `.apm/skills/…` and runs
the same assertions against the bundle) → commit both. The bundle is a build
artifact but is committed, because it is the file skill consumers receive.

## Why Node.js (not pandoc, not PowerShell)

Pandoc is a converter, not a transformer: it has no notion of Confluence
macros, so the original pipeline had to patch its HTML output with perl
regexes afterwards — that's where the escaping bugs and recovery hacks lived.
Doing the macro work on the markdown AST *before* rendering removes that
whole class of problem, and the unified/remark ecosystem is the de-facto
standard for that (GFM, frontmatter, and XHTML serialization are one plugin
each; this converter is ~300 lines). PowerShell could do it via markdig, but
has no comparable plugin ecosystem, and Node is already present wherever
these AI-session skills run — one `npm install`, no pandoc binary from the
portal, same behavior on every machine and in CI.

## Usage

```bash
npm install          # once
node convert.js docs/my-doc.md --out-dir output --format html
```

Options:

| Option | Default | Meaning |
| --- | --- | --- |
| `--format <storage\|html>` | `storage` | `html` = Confluence HTML+ for the Atlassian Rovo MCP's `contentFormat: "html"` (macros as `data-type="extension"` divs — encoding captured from a live Rovo MCP page fetch); `storage` = Confluence storage XML for tools that accept a `storage` representation |
| `--out-dir <dir>` | `output` | Where output files are written |
| `--mermaid-mode <attachment\|inline>` | `attachment` | See below; `inline` is storage-format only |
| `--mermaid-filename-prefix <prefix>` | `<stem>-mermaid` | Attachment filename prefix; use `mermaid-block` for pages whose attachments were uploaded by the original GitHub Action |
| `--mermaid-revisions <json>` | all `1` | Map of attachment filename → macro `revision`, e.g. `'{"my-doc-mermaid-1.mmd":3}'`. Must track each attachment's version on the page |
| `--title <title>` | first H1, else filename | Page title written to meta.json |
| `--keep-first-h1` | off | Keep the first H1 in the body (default strips it, matching `STRIP_FIRST_H1=true` in the original action) |

Outputs in `--out-dir`:

- `<stem>.confluence.html` (html) or `<stem>.storage.xml` (storage) — the page body
- `<stem>.meta.json` — title, format, body file path, attachment list
  (`filename`, `path`, `revision`, `sha256`), and the doc's `confluence`
  frontmatter echoed back
- `mermaid/<prefix>-<n>.mmd` — diagram sources (attachment mode only)

## Doc frontmatter

YAML frontmatter is parsed, stripped from the body (it never reaches
Confluence), and echoed under `confluence` in meta.json. The publish flow uses
it as the doc ↔ page mapping and diagram sync state:

```yaml
---
confluence:
  publish: false        # optional; false = doc is excluded from publishing
  pageId: "5521470001"
  spaceId: <space the page lives in — used when creating the page>
  parentId: <parent page ID — controls where the page sits in the hierarchy>
  title: <title as last published>
  bodySha256: <hash of last published body file>
  diagrams:
    my-doc-mermaid-1.mmd:
      sha256: <hash of last published .mmd>
      revision: <attachment version on the page>
---
```

**Which docs get published is opt-in**: only files with a `confluence:` block
are Confluence docs — everything else in a `docs/` folder is invisible to the
publish flow, so mixed folders need no ignore file. `publish: false` hard-
excludes a doc that must keep its identity block (e.g. a retired page): the
converter refuses it with **exit code 2 and writes no output**, so the
exclusion is enforced mechanically rather than by the publishing agent's
judgment. There is deliberately no override flag — re-enabling means a human
removing `publish: false` from the doc.

The `bodySha256` and per-attachment `sha256` values in meta.json make change
detection local: compare them to the frontmatter values — no Confluence reads
needed to know whether the page needs an update or which diagrams to
re-upload. (`title` is tracked separately because the H1 is stripped from the
body, so a title-only edit never changes the body hash.)

## What gets converted

- GFM markdown (tables, strikethrough, autolinks) → XHTML body
- ` ```mermaid ` fences → `mermaid-cloud` macros for the
  **Mermaid Diagrams for Confluence** app:
  - `attachment` mode: macro references a `.mmd` attachment by `filename` +
    `revision`; the listed files must exist as attachments on the page (the
    app stores all diagrams as attachments by design)
  - `inline` mode (storage format only): diagram source embedded in the
    macro's `<ac:plain-text-body>` CDATA. **Unverified**: the vendor documents
    the app as attachment-only, so this likely does not render; kept for
    experimentation
- Other code fences:
  - html format → left as `<pre><code class="language-x">`, which HTML+ maps
    to a native code block
  - storage format → Confluence `code` macros with the language parameter and
    a CDATA body (no entity-escaping issues by construction)
- Fence labels `appsettings`, `app-settings`, `function-app-settings`,
  `functionappsettings` are normalized to `json` (carried over from the
  original pipeline)
- GFM task-list checkboxes → ☑ / ☐ text (Confluence rejects `<input>`)
- YAML frontmatter → stripped from body, echoed in meta.json
- First H1 → page title (stripped from body by default)

Intentionally dropped from the old pipeline: the perl recovery hacks for
malformed backtick blocks (``` `` json ``` etc.) — those patched degraded
input; well-formed markdown doesn't need them.

## Testing

```bash
npm test          # runs against the source (convert.js)
npm run test:bundle   # rebuilds the skill bundle and runs the same assertions against it
```

Converts `test/fixtures/solution-architecture.md` (a restored copy of one of
the original demo docs) in both formats and asserts the macro shapes,
frontmatter handling, hashes, and revision mapping. Run `test:bundle` before committing so the shipped
`convert.mjs` never drifts from the source.
