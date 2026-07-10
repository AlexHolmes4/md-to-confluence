# Markdown → Confluence publishing (AI-session skill)

Publish markdown docs — including mermaid diagrams rendered by the
**Mermaid Diagrams for Confluence** app — to Confluence pages from an AI
session, using only the official Atlassian (Rovo) MCP. No API tokens on
anyone's machine; page identity and sync state live in each doc's YAML
frontmatter. Publishing is **opt-in per doc**: only files with a
`confluence:` frontmatter block are in scope (the block's `spaceId`/`parentId`
place new pages in the right hierarchy), and a doc marked `publish: false` is
refused by the converter itself — mixed docs folders need no ignore file.

> ## ⚠️ Upstream dependency: attachment upload via the Rovo MCP
>
> The full happy path depends on
> [ECO-1361](https://jira.atlassian.com/browse/ECO-1361) (*"native file
> upload capability for the Rovo MCP server"* — **In Progress** at Atlassian).
> The mermaid app stores every diagram as a page attachment, and today the
> Rovo MCP cannot upload attachments.
>
> **Works today:** creating/updating pages, and text-only updates to pages
> whose diagrams are already attached (the skill diffs diagram hashes locally
> and skips uploads when nothing changed).
>
> **Blocked until ECO-1361 ships:** publishing new or changed diagrams
> purely via MCP. The skill detects this and stops before writing a body
> that would reference missing attachments.
>
> **When it ships, do this before rolling out:**
> 1. Inspect the new attachment tool's name and schema; the skill references
>    it generically in Step 3 — update `SKILL.md` if the shape differs.
> 2. Live round-trip test (create): new page → upload `.mmd` attachments →
>    verify both diagrams render.
> 3. Live round-trip test (update): change one diagram → skill re-uploads
>    only that one → confirm the response's attachment version, pass it via
>    `--mermaid-revisions`, verify the macro re-renders (this confirms the
>    vendor's rule that macro `revision` = attachment version).
> 4. Re-run the skill's verify step expectations and update the frontmatter
>    write-back if the tool returns versions in a different field.

## Repo layout

| Path | Role |
| --- | --- |
| `.apm/skills/publish-confluence/` | **The distributable skill package** ([agentskills.io](https://agentskills.io) format, [APM](https://microsoft.github.io/apm/) producer convention): `SKILL.md` (the guardrailed publish flow — also the consumer documentation; APM has no separate README convention) + `convert.mjs` (self-contained converter bundle, zero runtime deps, Node ≥ 18) |
| `md2confluence/` | Converter development home: source, tests, lockfile, dev docs ([README](md2confluence/README.md)) |

## Consuming the skill (other teams)

```bash
apm install <owner>/<repo>/publish-confluence
```

APM locks the resolved commit in `apm.lock.yaml` and deploys the skill folder
to the consumer's harness directory (`.claude/skills/`, `.agents/skills/`).
Consumers need Node ≥ 18 and a connected Atlassian MCP — no `npm install`, no
Confluence credentials. Everything an agent needs to run the flow is in
`SKILL.md`; humans start here and in [md2confluence/README.md](md2confluence/README.md).

## Developing

```bash
cd md2confluence
npm install        # dev only — consumers never do this
npm test           # source assertions (both output formats)
npm run test:bundle  # rebuild skill bundle + same assertions against it
```
