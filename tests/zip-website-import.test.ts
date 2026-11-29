import * as zlib from "zlib";
import { extractStaticWebsiteZip } from "../lib/zip/zip-extractor";

// Helper to create valid in-memory ZIP archives
function createTestZipBuffer(
  files: { path: string; content: string | Buffer; compression?: 0 | 8 }[]
): Buffer {
  const localHeaders: Buffer[] = [];
  const centralHeaders: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const filenameBuf = Buffer.from(file.path, "utf8");
    const contentBuf = Buffer.isBuffer(file.content)
      ? file.content
      : Buffer.from(file.content, "utf8");

    const method = file.compression ?? 8;
    let compressed: Buffer;
    if (method === 0) {
      compressed = contentBuf;
    } else {
      compressed = zlib.deflateRawSync(contentBuf);
    }

    // Local file header: 30 bytes
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); // signature
    lh.writeUInt16LE(20, 4); // version needed
    lh.writeUInt16LE(0x0800, 6); // flags: UTF-8
    lh.writeUInt16LE(method, 8); // compression method
    lh.writeUInt16LE(0, 10); // mod time
    lh.writeUInt16LE(0, 12); // mod date
    lh.writeUInt32LE(0, 14); // crc-32 (dummy)
    lh.writeUInt32LE(compressed.length, 18); // compressed size
    lh.writeUInt32LE(contentBuf.length, 22); // uncompressed size
    lh.writeUInt16LE(filenameBuf.length, 26); // file name length
    lh.writeUInt16LE(0, 28); // extra field length

    localHeaders.push(lh, filenameBuf, compressed);

    // Central directory header: 46 bytes
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); // signature
    cd.writeUInt16LE(20, 4); // version made by
    cd.writeUInt16LE(20, 6); // version needed
    cd.writeUInt16LE(0x0800, 8); // flags: UTF-8
    cd.writeUInt16LE(method, 10); // compression method
    cd.writeUInt16LE(0, 12); // mod time
    cd.writeUInt16LE(0, 14); // mod date
    cd.writeUInt32LE(0, 16); // crc-32 (dummy)
    cd.writeUInt32LE(compressed.length, 20); // compressed size
    cd.writeUInt32LE(contentBuf.length, 24); // uncompressed size
    cd.writeUInt16LE(filenameBuf.length, 28); // file name length
    cd.writeUInt16LE(0, 30); // extra field length
    cd.writeUInt16LE(0, 32); // comment length
    cd.writeUInt16LE(0, 34); // disk number start
    cd.writeUInt16LE(0, 36); // internal file attributes
    cd.writeUInt32LE(0, 38); // external file attributes
    cd.writeUInt32LE(offset, 42); // local header offset

    centralHeaders.push(cd, filenameBuf);
    offset += lh.length + filenameBuf.length + compressed.length;
  }

  const cdStart = offset;
  let cdSize = 0;
  for (const b of centralHeaders) cdSize += b.length;

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // disk where CD starts
  eocd.writeUInt16LE(files.length, 8); // number of entries on this disk
  eocd.writeUInt16LE(files.length, 10); // total number of entries
  eocd.writeUInt32LE(cdSize, 12); // size of CD
  eocd.writeUInt32LE(cdStart, 16); // offset of CD
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localHeaders, ...centralHeaders, eocd]);
}

interface TestRunResult {
  name: string;
  passed: boolean;
  details?: string;
}

const results: TestRunResult[] = [];

function assert(name: string, condition: boolean, details?: string) {
  results.push({
    name,
    passed: condition,
    details: condition ? undefined : details || "Assertion failed",
  });
  console.log(`${condition ? "✅ PASS" : "❌ FAIL"}: ${name}`);
  if (!condition && details) {
    console.log(`   Details: ${details}`);
  }
}

// --------------------------------------------------------------------------
// TEST 1: Simple HTML Website
// --------------------------------------------------------------------------
const simpleZip = createTestZipBuffer([
  {
    path: "index.html",
    content: `<!DOCTYPE html><html><head><title>Simple Site</title><link rel="stylesheet" href="style.css"></head><body><h1>Welcome</h1></body></html>`,
  },
  {
    path: "style.css",
    content: `body { font-family: sans-serif; background: #fff; }`,
  },
]);

const res1 = extractStaticWebsiteZip(simpleZip);
assert("Test 1: Simple HTML website extracts successfully", res1.success);
assert("Test 1: Finds index.html as homepage", res1.htmlPages.length === 1 && res1.htmlPages[0].path === "index.html");
assert("Test 1: Finds style.css stylesheet", res1.cssFiles.length === 1 && res1.cssFiles[0].path === "style.css");

// --------------------------------------------------------------------------
// TEST 2: Multi-Page Website with Internal Navigation
// --------------------------------------------------------------------------
const multiPageZip = createTestZipBuffer([
  {
    path: "index.html",
    content: `<html><body><nav><a href="about.html">About</a><a href="contact.html">Contact</a></nav></body></html>`,
  },
  {
    path: "about.html",
    content: `<html><body><h1>About Us</h1><a href="index.html">Home</a></body></html>`,
  },
  {
    path: "contact.html",
    content: `<html><body><h1>Contact Us</h1><a href="index.html">Home</a></body></html>`,
  },
]);

const res2 = extractStaticWebsiteZip(multiPageZip);
assert("Test 2: Multi-page website extracts all 3 pages", res2.success && res2.htmlPages.length === 3);
assert("Test 2: Preserves about.html and contact.html paths", 
  res2.htmlPages.some(p => p.path === "about.html") && res2.htmlPages.some(p => p.path === "contact.html")
);

// --------------------------------------------------------------------------
// TEST 3: Nested CSS, JS, and Asset Folders
// --------------------------------------------------------------------------
const nestedZip = createTestZipBuffer([
  {
    path: "index.html",
    content: `<html><head><link rel="stylesheet" href="assets/css/style.css"><script src="assets/js/app.js"></script></head><body></body></html>`,
  },
  {
    path: "assets/css/style.css",
    content: `h1 { color: purple; }`,
  },
  {
    path: "assets/js/app.js",
    content: `console.log("App initialized");`,
  },
]);

const res3 = extractStaticWebsiteZip(nestedZip);
assert("Test 3: Nested folders preserved exactly", res3.success);
assert("Test 3: Finds assets/css/style.css", res3.cssFiles.some(f => f.path === "assets/css/style.css"));
assert("Test 3: Finds assets/js/app.js", res3.jsFiles.some(f => f.path === "assets/js/app.js"));

// --------------------------------------------------------------------------
// TEST 4: Binary Assets (Images, Custom Fonts, Icons, SVG)
// --------------------------------------------------------------------------
const fakePngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const fakeWoff2Bytes = Buffer.from("wOF2\x00\x01\x00\x00");

const assetsZip = createTestZipBuffer([
  { path: "index.html", content: `<html><body><img src="images/logo.png"></body></html>` },
  { path: "images/logo.png", content: fakePngBytes },
  { path: "fonts/inter.woff2", content: fakeWoff2Bytes },
  { path: "icons/star.svg", content: `<svg><path d="M0 0"/></svg>` },
]);

const res4 = extractStaticWebsiteZip(assetsZip);
assert("Test 4: Binary and SVG assets extracted", res4.success && res4.assetFiles.length === 3);
const pngAsset = res4.assetFiles.find(f => f.path === "images/logo.png");
assert("Test 4: Image MIME type detected as image/png", pngAsset?.mimeType === "image/png");
const woffAsset = res4.assetFiles.find(f => f.path === "fonts/inter.woff2");
assert("Test 4: Font MIME type detected as font/woff2", woffAsset?.mimeType === "font/woff2");

// --------------------------------------------------------------------------
// TEST 5: Filenames Containing Spaces
// --------------------------------------------------------------------------
const spacesZip = createTestZipBuffer([
  { path: "index.html", content: `<html><body><img src="images/hero banner.png"></body></html>` },
  { path: "our team.html", content: `<html><body><h1>Meet the Team</h1></body></html>` },
  { path: "images/hero banner.png", content: fakePngBytes },
]);

const res5 = extractStaticWebsiteZip(spacesZip);
assert("Test 5: Preserves filenames containing spaces", res5.success);
assert("Test 5: Finds 'our team.html'", res5.htmlPages.some(p => p.path === "our team.html"));
assert("Test 5: Finds 'images/hero banner.png'", res5.assetFiles.some(p => p.path === "images/hero banner.png"));

// --------------------------------------------------------------------------
// TEST 6: Common Root Directory Strip (e.g. zipped subfolder `my-project/`)
// --------------------------------------------------------------------------
const folderWrappedZip = createTestZipBuffer([
  { path: "website-dist/index.html", content: `<html><body><h1>Dist Root</h1></body></html>` },
  { path: "website-dist/about.html", content: `<html><body><h1>About</h1></body></html>` },
  { path: "website-dist/css/style.css", content: `body { margin: 0; }` },
]);

const res6 = extractStaticWebsiteZip(folderWrappedZip);
assert("Test 6: Root prefix detected and stripped", res6.success && res6.rootPrefix === "website-dist/");
assert("Test 6: index.html normalized to root", res6.htmlPages.some(p => p.path === "index.html"));
assert("Test 6: about.html normalized to root", res6.htmlPages.some(p => p.path === "about.html"));
assert("Test 6: css/style.css normalized to root", res6.cssFiles.some(p => p.path === "css/style.css"));

// --------------------------------------------------------------------------
// TEST 7: Security: Malicious Path Traversal (Zip Slip) Rejected
// --------------------------------------------------------------------------
const maliciousZip = createTestZipBuffer([
  { path: "index.html", content: `<html><body>Safe</body></html>` },
  { path: "../../etc/passwd", content: `root:x:0:0:...` },
]);

const res7 = extractStaticWebsiteZip(maliciousZip);
assert("Test 7: Malicious path traversal entry blocked", !res7.success);
assert("Test 7: Returns security error for path traversal", res7.errors.some(e => e.includes("path traversal")));

// --------------------------------------------------------------------------
// TEST 8: Security: Executable Binaries Rejected
// --------------------------------------------------------------------------
const executableZip = createTestZipBuffer([
  { path: "index.html", content: `<html><body>Safe</body></html>` },
  { path: "bin/malware.exe", content: Buffer.from("MZ\x90\x00") },
]);

const res8 = extractStaticWebsiteZip(executableZip);
assert("Test 8: Executable binary blocked", !res8.success);
assert("Test 8: Returns security error for executable", res8.errors.some(e => e.includes("Executable or binary")));

// --------------------------------------------------------------------------
// TEST 9: Security: Server-Side Scripts Detected & Warned (PHP)
// --------------------------------------------------------------------------
const phpZip = createTestZipBuffer([
  { path: "index.html", content: `<html><body>Safe</body></html>` },
  { path: "api/submit.php", content: `<?php echo "Server execution"; ?>` },
]);

const res9 = extractStaticWebsiteZip(phpZip);
assert("Test 9: Archive succeeds with static index.html", res9.success);
assert("Test 9: Server-side PHP script flagged with warning", res9.warnings.some(w => w.code === "SERVER_SIDE_CODE_DETECTED"));
assert("Test 9: PHP script excluded from executable output", !res9.files.some(f => f.path.endsWith(".php")));

// --------------------------------------------------------------------------
// TEST 10: Missing index.html Rejected
// --------------------------------------------------------------------------
const missingIndexZip = createTestZipBuffer([
  { path: "about.html", content: `<html><body>No Index</body></html>` },
  { path: "style.css", content: `body {}` },
]);

const res10 = extractStaticWebsiteZip(missingIndexZip);
assert("Test 10: Missing index.html archive fails validation", !res10.success);
assert("Test 10: Returns error requiring index.html", res10.errors.some(e => e.includes("index.html")));

// --------------------------------------------------------------------------
// TEST 11: Invalid / Corrupt ZIP File
// --------------------------------------------------------------------------
const corruptBuffer = Buffer.from("This is definitely not a zip file header!");
const res11 = extractStaticWebsiteZip(corruptBuffer);
assert("Test 11: Corrupt archive fails cleanly without throwing", !res11.success);
assert("Test 11: Reports corrupted ZIP error", res11.errors.some(e => e.includes("signature")));

// --------------------------------------------------------------------------
// TEST 12: Stored (Uncompressed method 0) Files
// --------------------------------------------------------------------------
const storedZip = createTestZipBuffer([
  { path: "index.html", content: `<h1>Stored HTML</h1>`, compression: 0 },
  { path: "style.css", content: `h1 { font-size: 2rem; }`, compression: 0 },
]);

const res12 = extractStaticWebsiteZip(storedZip);
assert("Test 12: Handles uncompressed (Store method 0) ZIP entries", res12.success && res12.files.length === 2);

// Summary
const totalTests = results.length;
const passedTests = results.filter(r => r.passed).length;
console.log(`\n========================================`);
console.log(`ZIP IMPORT TEST SUITE RESULTS: ${passedTests}/${totalTests} PASSED`);
console.log(`========================================`);

if (passedTests !== totalTests) {
  process.exit(1);
}
