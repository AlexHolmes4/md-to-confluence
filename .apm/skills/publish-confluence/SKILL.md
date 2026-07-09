---
name: publish-confluence
description: Use when the user asks to publish, upload, sync, or update a local markdown doc to a Confluence page — especially docs containing mermaid diagrams, code fences, or when page bodies need Confluence macros.
---

# Publish Markdown to Confluence

Convert the doc with `convert.mjs` — the self-contained converter bundled in
this skill's directory (needs only Node ≥ 18; no installs) — publish body and
diagram attachments through the Atlassian MCP, and record page identity in the
doc's frontmatter. Never hand-convert markdown to Confluence markup
in-session — the converter's output is reproducible and reviewable; yours is
not.

## Doc frontmatter = page identity

Each doc carries its Confluence state in YAML frontmatter. The converter
strips it from the page body and echoes it under `confluence` in meta.json:

```yaml
---
confluence:
  pageId: "5521470001"        # written back after first publish
  title: CPS Payments…         # title as last published
  bodySha256: a81c…            # hash of the last-published body (from meta.json)
  diagrams:                    # last-published state per diagram attachment
    my-doc-mermaid-1.mmd:
      sha256: 3f2a…            # hash of the published .mmd (from meta.json)
      revision: 2              # attachment version on the page
---
```

This block is the single source of truth for create-vs-update and for change
detection — never search Confluence by title to find a page. The repo doc is
the source of truth for content: a publish overwrites any manual edits made
on the page.

## Step 1 — Convert

```bash
node <this skill's directory>/convert.mjs <doc.md> --out-dir output --format html \
  [--mermaid-revisions '{"<filename>":<revision>,…}'] [--title "..."]
```

(`--format html` targets the Rovo MCP's `contentFormat: "html"`; use
`--format storage` only for an MCP whose page tools accept a `storage`
representation.)

Build `--mermaid-revisions` from the frontmatter `diagrams` block so unchanged
diagrams keep their existing attachment revision. Then read
`output/<stem>.meta.json`: `title`, `bodyFile`, `contentFormat`,
`attachments[] {filename, path, revision, sha256}`, and `confluence` (the
frontmatter echo).

The first H1 becomes the page title and is stripped from the body
(`--keep-first-h1` to keep it).

## Step 2 — Diff everything locally (no Confluence reads)

Compare meta.json against the frontmatter:

- each attachment's `sha256` vs the `diagrams` entry with the same filename —
  mismatch or missing entry → that diagram needs upload
- `bodySha256` vs frontmatter `bodySha256`, and `title` vs frontmatter
  `title` — the body check alone misses title-only edits (the H1 is stripped
  from the body)

**Nothing changed** (body, title, and all diagrams match) → report "already
up to date" and STOP. No MCP calls, no page-version bump.

If anything needs upload and the session's MCP has no attachment-upload tool
yet (Atlassian is shipping it — jira.atlassian.com/browse/ECO-1361), STOP
before writing the page body: a body whose macros reference missing/stale
attachments renders broken diagrams. Report that diagram upload isn't
available and publish nothing.

## Step 3 — Publish

- **frontmatter has `pageId`** → update that page: fetch it first and run two
  mandatory checks before any write:
  - page missing → stop and ask the user; never silently create a replacement
  - **target check**: the fetched page's current title must match the
    frontmatter `title`. Mismatch (or no `title` recorded yet) → stop and
    confirm the target with the user — this catches a doc pointed at the
    wrong page (copy-pasted or tampered frontmatter) before it overwrites it,
    and legitimate page renames.

  Then:
  1. Upload each changed `.mmd` via the MCP attachment tool, noting the new
     attachment version numbers.
  2. If anything was uploaded, re-run Step 1 with `--mermaid-revisions`
     reflecting the new versions and use that body.
  3. `updateConfluencePage` with the `bodyFile` contents and
     `contentFormat: "html"`. Keep the existing title unless asked.
- **no `pageId`** → create: `createConfluencePage` under the parent page /
  space the user specified (ask if missing — never guess), body from
  `bodyFile`, title from meta.json. Then upload all `.mmd` attachments —
  first upload is version 1, which already matches the default macro
  revision, so no body rewrite is needed.

## Step 4 — Verify, write back, report

1. Fetch the page and confirm one `data-extension-key="mermaid-cloud"` per
   diagram (in an HTML+ fetch). If they're gone, the body went through a
   markdown/ADF conversion — wrong `contentFormat`; fix and republish.
2. Update the doc's frontmatter: `pageId` (after a create), `title`,
   `bodySha256` (from the meta.json of the conversion actually published),
   and each diagram's `sha256` + `revision`. Suggest committing the doc so
   the identity travels with it.
3. Report page URL, title, created vs updated, diagrams uploaded vs reused.

## Common mistakes

| Temptation | Reality |
|---|---|
| "Confluence understands markdown — send the .md as the body" | Macros never happen; mermaid fences become dead code blocks. Convert first. |
| Sending storage XML (`<ac:structured-macro>`) as the HTML+ body | The Rovo MCP strips it silently. HTML+ macros are `data-type="extension"` divs — the converter emits them; don't build either by hand. |
| Page not found by `pageId`, so create a new one to keep moving | That forks the doc and orphans the old page's comments/history. Stop and ask. |
| Skipping the target check because "the pageId is right there" | The frontmatter can be copy-pasted or tampered with; the title match is what proves the ID points at the doc's own page. |
| Updating the body when diagram uploads failed or are unavailable | Macros point at attachments that aren't there; reviewers see broken diagrams. All-or-nothing per publish. |
| Skipping frontmatter write-back after publishing | Next publish re-uploads every diagram and can't trust revisions. The write-back IS the sync state. |
| Skipping the post-publish fetch because the API returned 200 | 200 proves the write, not that macros survived. Verify the body. |
