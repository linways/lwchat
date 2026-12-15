// Read, create and edit Google documents with the logged-in user's own OAuth
// token — so it only touches what that user can open/edit. Reads use
// drive.readonly; writes use the Docs API (documents scope).
// Native Google Docs come back as Markdown via files.export; uploaded Word
// files (.docx, what Drive previews with ?rtpof=true) are downloaded and their
// text pulled out of the zip with node:zlib — no dependency (ADR-001).
import { inflateRawSync } from "node:zlib";
import { requireAuth } from "./auth.js";
import { fetchWithRetry } from "./chat-api.js";

const DRIVE = "https://www.googleapis.com/drive/v3/files";
const GDOC = "application/vnd.google-apps.document";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const MAX_BYTES = 25 * 1024 * 1024;

// URL (…/d/<id>/…, …?id=<id>) or a bare file id → id. Null if neither.
function parseDocId(ref) {
  const s = String(ref || "").trim();
  const m = s.match(/\/d\/([A-Za-z0-9_-]{15,})/) || s.match(/[?&]id=([A-Za-z0-9_-]{15,})/);
  if (m) return m[1];
  return /^[A-Za-z0-9_-]{15,}$/.test(s) ? s : null;
}

function decodeXml(s) {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

// Pull one entry out of a zip buffer (stored or deflate). Reads the central
// directory, so it works on zips written with data descriptors (Word does).
function unzipEntry(buf, name) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("Not a valid .docx (zip directory not found).");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    if (buf.toString("utf8", p + 46, p + 46 + nameLen) === name) {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + csize);
      return method === 0 ? data : inflateRawSync(data);
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error(`Not a valid .docx (${name} missing).`);
}

function paragraphText(p) {
  let text = "";
  for (const m of p.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\/>|<w:(?:br|cr)\b[^>]*\/>/g)) {
    text += m[1] !== undefined ? decodeXml(m[1]) : m[0].startsWith("<w:tab") ? "\t" : "\n";
  }
  const style = (p.match(/<w:pStyle w:val="([^"]+)"/) || [])[1] || "";
  const head = style === "Title" ? 1 : Number((style.match(/^Heading(\d)$/) || [])[1]) || 0;
  if (head && text.trim()) return `${"#".repeat(head)} ${text}`;
  if (p.includes("<w:numPr>") && text.trim()) {
    const lvl = Number((p.match(/<w:ilvl w:val="(\d+)"/) || [])[1]) || 0;
    return `${"  ".repeat(lvl)}- ${text}`;
  }
  return text;
}

// document.xml → readable text. Paragraphs per line, headings as #, list items
// as "-", table rows as "| a | b |". shortcut: hyperlinks, images, headers/
// footers and comments are dropped — add them if a real doc needs them.
function docxToText(buf) {
  const xml = unzipEntry(buf, "word/document.xml").toString("utf8");
  const lines = [];
  let depth = 0;
  let cell = [];
  let row = [];
  for (const m of xml.matchAll(/<w:p[ >][\s\S]*?<\/w:p>|<w:tbl>|<\/w:tbl>|<\/w:tc>|<\/w:tr>/g)) {
    const t = m[0];
    if (t === "<w:tbl>") depth++;
    else if (t === "</w:tbl>") depth = Math.max(0, depth - 1);
    else if (t === "</w:tc>") { row.push(cell.join(" ").trim()); cell = []; }
    else if (t === "</w:tr>") { lines.push(`| ${row.join(" | ")} |`); row = []; }
    else if (depth) { const s = paragraphText(t).trim(); if (s) cell.push(s); }
    else lines.push(paragraphText(t));
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

async function driveGet(url, accept, init = {}) {
  const res = await fetchWithRetry(url, { ...init, headers: { Authorization: `Bearer ${await requireAuth()}`, ...init.headers } });
  if (res.ok) return res;
  const body = await res.json().catch(() => ({}));
  const msg = body.error?.message || res.statusText;
  if (res.status === 403 && /insufficient authentication scopes/i.test(msg)) {
    throw new Error("lwchat has no Drive read permission yet. Run `lwchat auth login` once to grant it (one extra consent screen).");
  }
  if (res.status === 403 && /has not been used|is disabled|SERVICE_DISABLED/i.test(msg + (body.error?.status || ""))) {
    const api = (msg.match(/Google ([A-Za-z ]+?) API/) || [])[1] || "Google";
    const link = (msg.match(/https:\/\/console\.developers\.google\.com\/\S+?(?=[\s.]*(?:\s|$))/) || [])[0];
    throw new Error(`The ${api} API is not enabled on lwchat's OAuth client project. Ask its owner to enable it${link ? `: ${link}` : ""} (or log in with your own --client-id/--client-secret).`);
  }
  if (res.status === 400 && /not supported for this document/i.test(msg)) {
    throw new Error('Only native Google Docs can be edited, and this is an uploaded Word file. Make a copy first: lwchat doc <url> | lwchat doc create "<title>" --stdin');
  }
  if (res.status === 403) {
    throw new Error(`Google refused the request (403): ${msg}. For writes, you need edit access to the document.`);
  }
  if (res.status === 404) {
    throw new Error("Document not found, or your Google account can't open it. Ask the owner to share it with you.");
  }
  throw new Error(`Drive ${accept} failed (${res.status}): ${msg}`);
}

// ref = Drive/Docs URL or file id. Returns { id, name, mime_type, url, text }.
async function readDoc(ref) {
  const id = parseDocId(ref);
  if (!id) throw new Error("Give a Google Docs/Drive URL or a file id.");
  const meta = await (await driveGet(
    `${DRIVE}/${id}?fields=id,name,mimeType,size,webViewLink&supportsAllDrives=true`, "metadata")).json();
  if (Number(meta.size) > MAX_BYTES) throw new Error(`File is ${Math.round(meta.size / 1048576)} MB; the limit is 25 MB.`);

  let text;
  if (meta.mimeType === GDOC) {
    // text/markdown is newer; some files/tenants still reject it — fall back to plain text.
    let res = await fetchWithRetry(`${DRIVE}/${id}/export?mimeType=text/markdown`, { headers: { Authorization: `Bearer ${await requireAuth()}` } });
    if (!res.ok) res = await driveGet(`${DRIVE}/${id}/export?mimeType=text/plain`, "export");
    text = await res.text();
  } else if (meta.mimeType === DOCX) {
    const res = await driveGet(`${DRIVE}/${id}?alt=media&supportsAllDrives=true`, "download");
    text = docxToText(Buffer.from(await res.arrayBuffer()));
  } else if (String(meta.mimeType).startsWith("text/")) {
    text = await (await driveGet(`${DRIVE}/${id}?alt=media&supportsAllDrives=true`, "download")).text();
  } else {
    throw new Error(`"${meta.name}" is ${meta.mimeType}; only Google Docs, .docx and text files are supported.`);
  }
  return { id: meta.id, name: meta.name, mime_type: meta.mimeType, url: meta.webViewLink, text };
}

// --- write (Docs API) ---

const DOCS = "https://docs.googleapis.com/v1/documents";
const docUrl = (id) => `https://docs.google.com/document/d/${id}/edit`;

// Markdown subset → Docs batchUpdate requests that insert it at `at`.
// Supports # headings, - / 1. lists (flat), **bold**, *italic*. Anything else
// stays literal text. shortcut: no nested lists, links, code or tables as
// formatting — use `doc batch` with raw requests for those.
function mdToRequests(md, at, { plain = false, lead = false } = {}) {
  const lines = md.replace(/\r\n/g, "\n").replace(/\n+$/, "").split("\n");
  if (lead) lines.unshift("");
  let text = "";
  const heads = [], inline = [], lists = [];
  for (const raw of lines) {
    const start = at + text.length;
    let line = raw, head = 0, preset = null, m;
    if (!plain) {
      if ((m = line.match(/^(#{1,6})\s+(.*)$/))) { head = m[1].length; line = m[2]; }
      else if ((m = line.match(/^\s*[-*+]\s+(.*)$/))) { preset = "BULLET_DISC_CIRCLE_SQUARE"; line = m[1]; }
      else if ((m = line.match(/^\s*\d+[.)]\s+(.*)$/))) { preset = "NUMBERED_DECIMAL_ALPHA_ROMAN"; line = m[1]; }
    }
    let shown = "";
    for (const tok of plain ? [line] : line.split(/(\*\*[^*]+\*\*|\*[^*\s][^*]*\*)/)) {
      const b = tok.match(/^\*\*([^*]+)\*\*$/), i = !b && tok.match(/^\*([^*\s][^*]*)\*$/);
      const s = (b || i) ? (b || i)[1] : tok;
      if (b || i) inline.push({ s: start + shown.length, e: start + shown.length + s.length, key: b ? "bold" : "italic" });
      shown += s;
    }
    const range = { startIndex: start, endIndex: start + shown.length + 1 };
    if (head) heads.push({ range, head });
    if (preset) {
      const prev = lists[lists.length - 1];
      if (prev && prev.preset === preset && prev.range.endIndex === start) prev.range.endIndex = range.endIndex;
      else lists.push({ preset, range: { ...range } });
    }
    text += shown + "\n";
  }
  text = text.slice(0, -1); // the doc's own final newline ends the last paragraph
  // with `lead`, the first inserted \n ends the existing last paragraph — leave that paragraph's style alone
  const all = { startIndex: at + (lead ? 1 : 0), endIndex: at + text.length + 1 };
  return [
    { insertText: { location: { index: at }, text } },
    // inserted text inherits the neighbour's style; reset, then apply ours
    { updateParagraphStyle: { range: all, paragraphStyle: { namedStyleType: "NORMAL_TEXT" }, fields: "namedStyleType" } },
    { updateTextStyle: { range: all, textStyle: { bold: false, italic: false }, fields: "bold,italic" } },
    { deleteParagraphBullets: { range: all } },
    ...heads.map((h) => ({ updateParagraphStyle: { range: h.range, paragraphStyle: { namedStyleType: `HEADING_${h.head}` }, fields: "namedStyleType" } })),
    ...inline.map((x) => ({ updateTextStyle: { range: { startIndex: x.s, endIndex: x.e }, textStyle: { [x.key]: true }, fields: x.key } })),
    ...lists.map((l) => ({ createParagraphBullets: { range: l.range, bulletPreset: l.preset } })),
  ];
}

async function docsJson(url, label, body) {
  const res = await driveGet(url, label, body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  return res.json();
}

const getDoc = (id) => docsJson(`${DOCS}/${id}?fields=documentId,title,revisionId,body.content(startIndex,endIndex)`, "read");
const batchUpdate = (id, requests, writeControl) =>
  docsJson(`${DOCS}/${id}:batchUpdate`, "edit", { requests, ...(writeControl && { writeControl }) });

function needId(ref) {
  const id = parseDocId(ref);
  if (!id) throw new Error("Give a Google Docs URL or file id.");
  return id;
}

// Create a new Google Doc (in the user's Drive root), optionally with content.
async function createDoc(title, md, { plain, dryRun } = {}) {
  if (!title) throw new Error("A title is required.");
  const requests = md ? mdToRequests(md, 1, { plain }) : [];
  if (dryRun) return { dry_run: true, title, requests };
  const { documentId } = await docsJson(DOCS, "create", { title });
  if (requests.length) await batchUpdate(documentId, requests);
  return { id: documentId, title, url: docUrl(documentId) };
}

// Add md at the end of an existing native Doc; nothing existing is touched.
async function appendDoc(ref, md, { plain, dryRun } = {}) {
  const id = needId(ref);
  const doc = await getDoc(id);
  const last = doc.body.content[doc.body.content.length - 1];
  const at = last.endIndex - 1;
  const requests = mdToRequests(md, at, { plain, lead: at > last.startIndex });
  if (dryRun) return { dry_run: true, id, title: doc.title, requests };
  await batchUpdate(id, requests, { requiredRevisionId: doc.revisionId });
  return { id, title: doc.title, url: docUrl(id) };
}

// Replace the whole body (Docs keeps version history, so File > Version history restores it).
async function writeDoc(ref, md, { plain, dryRun } = {}) {
  const id = needId(ref);
  const doc = await getDoc(id);
  const end = doc.body.content[doc.body.content.length - 1].endIndex;
  const requests = [
    ...(end - 1 > 1 ? [{ deleteContentRange: { range: { startIndex: 1, endIndex: end - 1 } } }] : []),
    ...mdToRequests(md, 1, { plain }),
  ];
  if (dryRun) return { dry_run: true, id, title: doc.title, requests };
  await batchUpdate(id, requests, { requiredRevisionId: doc.revisionId });
  return { id, title: doc.title, url: docUrl(id) };
}

async function replaceInDoc(ref, find, replacement, { matchCase = false, dryRun } = {}) {
  const id = needId(ref);
  if (!find) throw new Error("--find needs a non-empty value.");
  const requests = [{ replaceAllText: { containsText: { text: find, matchCase }, replaceText: replacement } }];
  if (dryRun) return { dry_run: true, id, requests };
  const r = await batchUpdate(id, requests);
  return { id, url: docUrl(id), occurrences_changed: r.replies?.[0]?.replaceAllText?.occurrencesChanged || 0 };
}

// Escape hatch: send raw Docs API requests (tables, images, links, styles…).
async function batchDoc(ref, requests, { dryRun } = {}) {
  const id = needId(ref);
  if (!Array.isArray(requests) || !requests.length) throw new Error("Requests must be a non-empty JSON array.");
  if (dryRun) return { dry_run: true, id, requests };
  const r = await batchUpdate(id, requests);
  return { id, url: docUrl(id), replies: r.replies || [] };
}

export { readDoc, parseDocId, docxToText, mdToRequests, createDoc, appendDoc, writeDoc, replaceInDoc, batchDoc };
