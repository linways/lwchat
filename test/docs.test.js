import { test } from "node:test";
import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import { parseDocId, docxToText } from "../lib/docs.js";

// Minimal one-entry zip (deflate) so docxToText runs without a fixture file.
function zip(name, content) {
  const data = deflateRawSync(Buffer.from(content));
  const n = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8);
  local.writeUInt32LE(data.length, 18); local.writeUInt16LE(n.length, 26);
  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(8, 10);
  cd.writeUInt32LE(data.length, 20); cd.writeUInt16LE(n.length, 28); cd.writeUInt32LE(0, 42);
  const body = Buffer.concat([local, n, data]);
  const dir = Buffer.concat([cd, n]);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(dir.length, 12); eocd.writeUInt32LE(body.length, 16);
  return Buffer.concat([body, dir, eocd]);
}

test("parseDocId takes URLs (incl. Office-preview params) and bare ids", () => {
  const id = "1GHZltIkMhO0XcHi3vx35v6lYqbbrmaTi";
  assert.equal(parseDocId(`https://docs.google.com/document/d/${id}/edit?usp=sharing&rtpof=true&sd=true`), id);
  assert.equal(parseDocId(`https://drive.google.com/open?id=${id}`), id);
  assert.equal(parseDocId(id), id);
  assert.equal(parseDocId("hello"), null);
  assert.equal(parseDocId(""), null);
});

test("docxToText keeps headings, lists, entities and tables", () => {
  const xml = `<w:document><w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Title &amp; scope</w:t></w:r></w:p>
    <w:p><w:r><w:t xml:space="preserve">Hello </w:t></w:r><w:r><w:t>world</w:t></w:r></w:p>
    <w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>sub item</w:t></w:r></w:p>
    <w:tbl><w:tr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>B</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
    <w:p><w:r><w:t>after</w:t></w:r></w:p>
  </w:body></w:document>`;
  assert.equal(
    docxToText(zip("word/document.xml", xml)),
    "# Title & scope\nHello world\n  - sub item\n| A | B |\nafter",
  );
});

test("docxToText rejects a non-docx buffer", () => {
  assert.throws(() => docxToText(Buffer.from("not a zip at all, definitely not a zip")), /Not a valid \.docx/);
});

import { mdToRequests } from "../lib/docs.js";

test("mdToRequests: headings, inline styles, flat lists, indices (UTF-16)", () => {
  const r = mdToRequests("# Hi\nsome **bold** and *it*\n- a\n- b\n1. x", 1);
  assert.equal(r[0].insertText.text, "Hi\nsome bold and it\na\nb\nx");
  const find = (k, f) => r.filter((q) => q[k] && f(q[k]));
  // heading covers "Hi\n" = [1,4)
  assert.deepEqual(find("updateParagraphStyle", (u) => u.paragraphStyle.namedStyleType === "HEADING_1")[0].updateParagraphStyle.range, { startIndex: 1, endIndex: 4 });
  // "bold" starts after "some " in line 2 (line 2 starts at index 4)
  assert.deepEqual(find("updateTextStyle", (u) => u.textStyle.bold === true)[0].updateTextStyle.range, { startIndex: 9, endIndex: 13 });
  assert.deepEqual(find("updateTextStyle", (u) => u.textStyle.italic === true)[0].updateTextStyle.range, { startIndex: 18, endIndex: 20 });
  // two bullets merge into one list; the numbered item starts its own
  const lists = r.filter((q) => q.createParagraphBullets).map((q) => q.createParagraphBullets);
  assert.equal(lists.length, 2);
  assert.deepEqual(lists[0].range, { startIndex: 21, endIndex: 25 });
  assert.equal(lists[1].bulletPreset, "NUMBERED_DECIMAL_ALPHA_ROMAN");
});

test("mdToRequests: --plain keeps markdown literal; lead adds a blank paragraph", () => {
  const plain = mdToRequests("# not a heading **x**", 5, { plain: true });
  assert.equal(plain[0].insertText.text, "# not a heading **x**");
  assert.equal(plain.length, 4); // insert + 3 resets, no heading/inline/list requests
  assert.equal(mdToRequests("a", 9, { lead: true })[0].insertText.text, "\na");
});

test("mdToRequests: lead keeps the existing last paragraph out of the style reset", () => {
  const r = mdToRequests("x", 10, { lead: true });
  assert.equal(r[0].insertText.text, "\nx");
  assert.deepEqual(r[1].updateParagraphStyle.range, { startIndex: 11, endIndex: 13 });
  assert.deepEqual(r[3].deleteParagraphBullets.range, { startIndex: 11, endIndex: 13 });
});
