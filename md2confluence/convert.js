#!/usr/bin/env node
/**
 * md2confluence — convert a Markdown file to Confluence storage format.
 *
 * Replaces the bash/perl/pandoc pipeline (convert-mermaid.sh, convert-codeblock.sh,
 * markdown-to-storage.sh) with a single unified/remark/rehype pipeline:
 *
 *   - GFM markdown (tables, task lists, strikethrough, autolinks) -> XHTML storage body
 *   - ```mermaid fences -> "Mermaid Diagrams for Confluence" (mermaid-cloud) macros,
 *     either as page-attachment references (.mmd files, matching the original GH Action)
 *     or as inline CDATA bodies (no attachment upload needed)
 *   - other fenced code blocks -> Confluence code macros with CDATA bodies
 *   - first H1 becomes the page title (and is stripped from the body by default)
 *
 * Outputs, under --out-dir:
 *   <stem>.storage.xml   Confluence storage-format body (representation: "storage")
 *   <stem>.meta.json     { title, storageFile, mermaidMode, attachments[] }
 *   mermaid/<stem>-mermaid-<n>.mmd   diagram sources (attachment mode only)
 */

import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkFrontmatter from 'remark-frontmatter';
import remarkGfm from 'remark-gfm';
import remarkRehype from 'remark-rehype';
import rehypeStringify from 'rehype-stringify';
import { visit } from 'unist-util-visit';
import { toString as mdastToString } from 'mdast-util-to-string';
import YAML from 'yaml';

const USAGE = `Usage: md2confluence <input.md> [options]

Options:
  --format <format>      "storage" (default) emits Confluence storage format
                         (ac:structured-macro XML) for the REST API or
                         storage-capable MCP servers;
                         "html" emits Confluence HTML+ (extension divs) for the
                         official Atlassian Rovo MCP's contentFormat: "html"
  --out-dir <dir>        Output directory (default: ./output)
  --mermaid-mode <mode>  "attachment" (default) writes .mmd files and emits
                         filename-referencing mermaid-cloud macros;
                         "inline" embeds the diagram source in the macro body
                         (storage format only)
  --mermaid-filename-prefix <prefix>
                         Attachment filename prefix (default: "<stem>-mermaid",
                         producing <stem>-mermaid-<n>.mmd). Use "mermaid-block"
                         to match attachments already uploaded by the original
                         GitHub Action (mermaid-block-<n>.mmd)
  --mermaid-revisions <json>
                         JSON map of attachment filename to macro revision,
                         e.g. '{"doc-mermaid-1.mmd":3}'. The revision should
                         match the attachment's version on the page.
                         Unlisted diagrams default to revision 1
  --title <title>        Page title override (default: first H1, else filename)
  --keep-first-h1        Keep the first H1 in the body (default: stripped,
                         since the title is set on the Confluence page itself)
  --help                 Show this help

YAML frontmatter in the input (e.g. a confluence: block holding pageId,
spaceId/parentId, and per-diagram state) is never rendered into the body; it
is parsed and echoed under the "confluence" key of <stem>.meta.json for the
publishing tool. A doc whose confluence block sets "publish: false" is
excluded: the converter refuses it (exit code 2) and writes no output.
`;

/** Fence labels that should be treated as another language. */
const LANGUAGE_ALIASES = {
  appsettings: 'json',
  'app-settings': 'json',
  'function-app-settings': 'json',
  functionappsettings: 'json',
};

function escapeXml(value) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/** Wrap text in CDATA, splitting any embedded "]]>" terminators. */
function cdata(value) {
  return `<![CDATA[${value.replaceAll(']]>', ']]]]><![CDATA[>')}]]>`;
}

function normalizeLanguage(lang) {
  if (!lang) return '';
  const lower = lang.toLowerCase().trim();
  return LANGUAGE_ALIASES[lower] ?? lower;
}

function mermaidAttachmentMacro(filename, revision) {
  return (
    '<ac:structured-macro ac:name="mermaid-cloud" ac:schema-version="1">' +
    `<ac:parameter ac:name="filename">${escapeXml(filename)}</ac:parameter>` +
    `<ac:parameter ac:name="revision">${revision}</ac:parameter>` +
    '</ac:structured-macro>'
  );
}

/**
 * Confluence HTML+ (contentFormat: "html") representation of the macro, as
 * captured from a live Rovo MCP getConfluencePage fetch of a rendered page.
 * data-parameters is attribute-escaped JSON; macroId is server-assigned and
 * intentionally omitted.
 */
function mermaidExtensionDiv(filename, revision) {
  const parameters = JSON.stringify({
    macroParams: {
      filename: { value: filename },
      revision: { value: String(revision) },
    },
    macroMetadata: {
      schemaVersion: { value: '1' },
      title: 'Mermaid Diagrams for Confluence',
    },
  });
  return (
    '<div data-type="extension" data-extension-key="mermaid-cloud" ' +
    'data-extension-type="com.atlassian.confluence.macro.core" ' +
    `data-parameters="${escapeXml(parameters)}"></div>`
  );
}

function mermaidInlineMacro(source) {
  return (
    '<ac:structured-macro ac:name="mermaid-cloud" ac:schema-version="1">' +
    `<ac:plain-text-body>${cdata(source)}</ac:plain-text-body>` +
    '</ac:structured-macro>'
  );
}

function codeMacro(language, code) {
  const langParam = language
    ? `<ac:parameter ac:name="language">${escapeXml(language)}</ac:parameter>`
    : '';
  return (
    '<ac:structured-macro ac:name="code">' +
    langParam +
    `<ac:plain-text-body>${cdata(code)}</ac:plain-text-body>` +
    '</ac:structured-macro>'
  );
}

/**
 * remark plugin: parse the leading YAML frontmatter into `state.frontmatter`
 * and drop it from the document — it is doc-local metadata (Confluence page
 * identity, diagram state) and must never reach the page body.
 */
function remarkFrontmatterExtract(state) {
  return (tree) => {
    const node = tree.children[0];
    if (node?.type !== 'yaml') return;
    try {
      state.frontmatter = YAML.parse(node.value) ?? {};
    } catch (error) {
      throw new Error(`Invalid YAML frontmatter: ${error.message}`);
    }
    tree.children.shift();
  };
}

/**
 * remark plugin: pull the first H1 out as the page title and (optionally)
 * remove it from the document. Result is reported via `state.title`.
 */
function remarkTitle(state, { stripFirstH1 }) {
  return (tree) => {
    const index = tree.children.findIndex(
      (node) => node.type === 'heading' && node.depth === 1
    );
    if (index === -1) return;
    state.title = mdastToString(tree.children[index]).trim();
    if (stripFirstH1) tree.children.splice(index, 1);
  };
}

/**
 * remark plugin: replace fenced code blocks with Confluence structured macros
 * (emitted as raw HTML nodes so they pass through rehype untouched).
 * Mermaid sources collected in attachment mode are reported via `state.diagrams`.
 */
function remarkConfluenceMacros(state, { format, mermaidMode, filenamePrefix, revisions }) {
  return (tree) => {
    visit(tree, 'code', (node, index, parent) => {
      const language = normalizeLanguage(node.lang);
      if (language === 'mermaid') {
        let macro;
        if (mermaidMode === 'attachment') {
          const filename = `${filenamePrefix}-${state.diagrams.length + 1}.mmd`;
          const revision = revisions[filename] ?? 1;
          state.diagrams.push({ filename, revision, source: node.value });
          macro =
            format === 'html'
              ? mermaidExtensionDiv(filename, revision)
              : mermaidAttachmentMacro(filename, revision);
        } else {
          macro = mermaidInlineMacro(node.value);
        }
        parent.children[index] = { type: 'html', value: macro };
      } else if (format === 'html') {
        // HTML+ maps <pre><code class="language-x"> to a native ADF code
        // block, so keep the default rendering — only normalize the label.
        node.lang = language || null;
      } else {
        parent.children[index] = { type: 'html', value: codeMacro(language, node.value) };
      }
    });
  };
}

/**
 * rehype plugin: GFM task-list checkboxes render as <input>, which Confluence
 * storage format rejects — replace them with unicode checkboxes.
 */
function rehypeTaskListText() {
  return (tree) => {
    visit(tree, 'element', (node, index, parent) => {
      if (node.tagName === 'input' && node.properties?.type === 'checkbox') {
        parent.children[index] = {
          type: 'text',
          value: node.properties.checked ? '☑ ' : '☐ ',
        };
      }
    });
  };
}

function deriveTitleFromFilename(stem) {
  return stem.replaceAll(/[-_]+/g, ' ').trim();
}

async function main() {
  const { values: opts, positionals } = parseArgs({
    options: {
      format: { type: 'string', default: 'storage' },
      'out-dir': { type: 'string', default: 'output' },
      'mermaid-mode': { type: 'string', default: 'attachment' },
      'mermaid-filename-prefix': { type: 'string' },
      'mermaid-revisions': { type: 'string' },
      title: { type: 'string' },
      'keep-first-h1': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
    allowPositionals: true,
  });

  if (opts.help || positionals.length !== 1) {
    process.stdout.write(USAGE);
    process.exit(opts.help ? 0 : 1);
  }

  const format = opts.format;
  if (!['storage', 'html'].includes(format)) {
    console.error(`Invalid --format: ${format} (expected: storage, html)`);
    process.exit(1);
  }

  const mermaidMode = opts['mermaid-mode'];
  if (!['attachment', 'inline'].includes(mermaidMode)) {
    console.error(`Invalid --mermaid-mode: ${mermaidMode} (expected: attachment, inline)`);
    process.exit(1);
  }
  if (format === 'html' && mermaidMode === 'inline') {
    console.error(
      'Inline mermaid mode is not supported with --format html: the HTML+ ' +
        'encoding for a bodied mermaid-cloud macro is unverified. Use ' +
        'attachment mode (default).'
    );
    process.exit(1);
  }

  let revisions = {};
  if (opts['mermaid-revisions']) {
    try {
      revisions = JSON.parse(opts['mermaid-revisions']);
    } catch {
      console.error(`Invalid --mermaid-revisions JSON: ${opts['mermaid-revisions']}`);
      process.exit(1);
    }
    // Revisions reach macro XML outside CDATA and may originate from doc
    // frontmatter (untrusted): accept positive integers only.
    for (const [filename, revision] of Object.entries(revisions)) {
      if (!Number.isInteger(revision) || revision < 1) {
        console.error(
          `Invalid revision for ${filename}: ${JSON.stringify(revision)} (must be a positive integer)`
        );
        process.exit(1);
      }
    }
  }

  const inputPath = positionals[0];
  const outDir = opts['out-dir'];
  const stem = path.basename(inputPath).replace(/\.(md|markdown)$/i, '');
  const filenamePrefix = opts['mermaid-filename-prefix'] || `${stem}-mermaid`;
  const markdown = await readFile(inputPath, 'utf8');

  const state = { title: '', frontmatter: {}, diagrams: [] };

  const file = await unified()
    .use(remarkParse)
    .use(remarkFrontmatter)
    .use(remarkGfm)
    .use(remarkFrontmatterExtract, state)
    .use(remarkTitle, state, { stripFirstH1: !opts['keep-first-h1'] })
    .use(remarkConfluenceMacros, state, { format, mermaidMode, filenamePrefix, revisions })
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(rehypeTaskListText)
    .use(rehypeStringify, {
      allowDangerousHtml: true,
      closeSelfClosing: true,
      characterReferences: { useNamedReferences: false },
    })
    .process(markdown);

  // Structural guardrail: a doc marked publish: false must never reach
  // Confluence. Refuse before writing any output so the publish flow has no
  // body file to work with. Deliberately no override flag — re-enabling
  // requires a human editing the doc's frontmatter.
  if (state.frontmatter.confluence?.publish === false) {
    console.error(
      `REFUSING TO CONVERT: ${inputPath} is marked "publish: false" in its ` +
        'confluence frontmatter — this doc is excluded from Confluence ' +
        'publishing. No output was written. Do not publish this doc.'
    );
    process.exit(2);
  }

  const body = String(file).trim() + '\n';
  const title = opts.title || state.title || deriveTitleFromFilename(stem);

  await mkdir(outDir, { recursive: true });
  const bodyFile = path.join(
    outDir,
    format === 'html' ? `${stem}.confluence.html` : `${stem}.storage.xml`
  );
  await writeFile(bodyFile, body);

  const attachments = [];
  if (state.diagrams.length > 0) {
    const mermaidDir = path.join(outDir, 'mermaid');
    await mkdir(mermaidDir, { recursive: true });
    for (const { filename, revision, source } of state.diagrams) {
      const diagramPath = path.join(mermaidDir, filename);
      const content = source.trimEnd() + '\n';
      await writeFile(diagramPath, content);
      attachments.push({
        filename,
        path: diagramPath,
        revision,
        sha256: createHash('sha256').update(content).digest('hex'),
      });
    }
  }

  const meta = {
    input: inputPath,
    title,
    bodySha256: createHash('sha256').update(body).digest('hex'),
    format,
    // storage: REST body.storage.representation; html: Rovo MCP contentFormat
    ...(format === 'html' ? { contentFormat: 'html' } : { representation: 'storage' }),
    bodyFile,
    mermaidMode,
    attachments,
    confluence: state.frontmatter.confluence ?? null,
  };
  const metaFile = path.join(outDir, `${stem}.meta.json`);
  await writeFile(metaFile, JSON.stringify(meta, null, 2) + '\n');

  console.log(`Title:        ${title}`);
  console.log(`Body (${format}): ${bodyFile}`);
  console.log(`Metadata:     ${metaFile}`);
  for (const { path: p } of attachments) {
    console.log(`Attachment:   ${p}`);
  }
}

main().catch((error) => {
  console.error(error.message ?? error);
  process.exit(1);
});
