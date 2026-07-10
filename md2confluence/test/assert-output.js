#!/usr/bin/env node
/** Sanity checks on the converted fixture output (storage + HTML+ formats). */
import { readFile, access, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import path from 'node:path';

// ---- storage format ----
const outDir = new URL('./output/', import.meta.url).pathname;
const body = await readFile(path.join(outDir, 'solution-architecture.storage.xml'), 'utf8');
const meta = JSON.parse(
  await readFile(path.join(outDir, 'solution-architecture.meta.json'), 'utf8')
);

assert.equal(meta.title, 'CPS Payments Solution Architecture');
assert.equal(meta.format, 'storage');
assert.equal(meta.representation, 'storage');
assert.ok(meta.bodyFile.endsWith('solution-architecture.storage.xml'));
assert.equal(meta.attachments.length, 2, 'expected two mermaid attachments');
for (const { path: p } of meta.attachments) await access(p);

// First H1 stripped, title not present as heading
assert.ok(!body.includes('<h1'), 'first H1 should be stripped');

// Two attachment-referencing mermaid macros
const mermaidMacros = body.match(/ac:name="mermaid-cloud"/g) ?? [];
assert.equal(mermaidMacros.length, 2);
assert.ok(body.includes('<ac:parameter ac:name="filename">solution-architecture-mermaid-1.mmd</ac:parameter>'));

// appsettings fence normalized to a json code macro with CDATA body
assert.ok(body.includes('<ac:structured-macro ac:name="code"><ac:parameter ac:name="language">json</ac:parameter><ac:plain-text-body><![CDATA[{'));
assert.ok(body.includes('"FUNCTIONS_WORKER_RUNTIME": "dotnet-isolated"'), 'code body must be unescaped inside CDATA');

// No stray <pre>/<input> elements; GFM table rendered
assert.ok(!body.includes('<pre'), 'no <pre> blocks should remain');
assert.ok(!body.includes('<input'), 'checkboxes must not render as <input>');
assert.ok(body.includes('<table>'), 'GFM table should render');
assert.ok(body.includes('☑') && body.includes('☐'), 'task list rendered as unicode');

// Mermaid attachment content preserved
const mmd = await readFile(meta.attachments[0].path, 'utf8');
assert.ok(mmd.startsWith('flowchart TD'));
assert.ok(mmd.includes('K -->|error| M[Move file to Error]'));

// Frontmatter: stripped from body, echoed in meta, hashes computed
assert.ok(!body.includes('pageId'), 'frontmatter must not leak into the body');
assert.ok(!body.includes('<hr />\n<h2>confluence'), 'frontmatter must not render as content');
assert.equal(meta.confluence.pageId, '5521470001');
assert.equal(meta.confluence.spaceId, '5521440001', 'spaceId must be echoed for the create path');
assert.equal(meta.confluence.parentId, '5521440976', 'parentId must be echoed for the create path');
assert.equal(meta.confluence.diagrams['mermaid-block-1.mmd'].revision, 2);
assert.match(meta.attachments[0].sha256, /^[0-9a-f]{64}$/);
assert.equal(meta.attachments[0].revision, 1, 'no --mermaid-revisions given: default 1');
assert.equal(
  meta.bodySha256,
  createHash('sha256').update(body).digest('hex'),
  'bodySha256 must hash the emitted body file'
);

// ---- HTML+ format (Rovo MCP contentFormat: "html") ----
const htmlDir = new URL('./output-html/', import.meta.url).pathname;
const htmlBody = await readFile(
  path.join(htmlDir, 'solution-architecture.confluence.html'),
  'utf8'
);
const htmlMeta = JSON.parse(
  await readFile(path.join(htmlDir, 'solution-architecture.meta.json'), 'utf8')
);

assert.equal(htmlMeta.format, 'html');
assert.equal(htmlMeta.contentFormat, 'html');
assert.equal(htmlMeta.representation, undefined);
assert.ok(htmlMeta.bodyFile.endsWith('solution-architecture.confluence.html'));

// No storage XML anywhere in HTML+ output
assert.ok(!htmlBody.includes('<ac:'), 'HTML+ body must not contain ac: storage XML');
assert.ok(!htmlBody.includes('CDATA'), 'HTML+ body must not contain CDATA');

// Two extension divs with the verified live encoding
const divs = htmlBody.match(/data-extension-key="mermaid-cloud"/g) ?? [];
assert.equal(divs.length, 2);
assert.ok(htmlBody.includes('data-extension-type="com.atlassian.confluence.macro.core"'));
assert.ok(
  htmlBody.includes('&quot;filename&quot;:{&quot;value&quot;:&quot;mermaid-block-1.mmd&quot;}'),
  'data-parameters must carry attribute-escaped macroParams JSON'
);

// --mermaid-filename-prefix honored in attachments too
assert.equal(htmlMeta.attachments[0].filename, 'mermaid-block-1.mmd');
assert.equal(htmlMeta.attachments.length, 2);

// --mermaid-revisions map applied per filename; unlisted default to 1
assert.ok(
  htmlBody.includes('&quot;revision&quot;:{&quot;value&quot;:&quot;1&quot;}'),
  'diagram 1 keeps default revision 1'
);
assert.ok(
  htmlBody.includes('&quot;revision&quot;:{&quot;value&quot;:&quot;7&quot;}'),
  'diagram 2 carries revision 7 from --mermaid-revisions'
);
assert.equal(htmlMeta.attachments[1].revision, 7);

// Code fences stay native pre/code with normalized language for ADF mapping
assert.ok(htmlBody.includes('<pre><code class="language-json">'), 'code fences stay pre/code in HTML+');

// ---- publish: false exclusion gate ----
// Runs the converter binary itself (CONVERT_BIN lets test:bundle point this
// at the shipped bundle) so the refusal is proven mechanical, not prose.
const convertBin =
  process.env.CONVERT_BIN ?? new URL('../convert.js', import.meta.url).pathname;
const excludedFixture = new URL('./fixtures/excluded-doc.md', import.meta.url).pathname;
const excludedOut = new URL('./output-excluded/', import.meta.url).pathname;
await rm(excludedOut, { recursive: true, force: true });
const refusal = spawnSync(
  process.execPath,
  [convertBin, excludedFixture, '--out-dir', excludedOut, '--format', 'html'],
  { encoding: 'utf8' }
);
assert.equal(refusal.status, 2, 'publish: false doc must be refused with exit code 2');
assert.match(refusal.stderr, /publish: false/, 'refusal must name the publish flag');
assert.match(refusal.stderr, /No output was written/);
await assert.rejects(access(excludedOut), 'excluded doc must produce no output at all');

console.log('All assertions passed.');
