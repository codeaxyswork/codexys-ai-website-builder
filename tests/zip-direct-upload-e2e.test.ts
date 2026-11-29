import * as fs from "fs";
import * as path from "path";
import * as zlib from "zlib";
import { NextRequest } from "next/server";
import { createClient as createSupabaseDirectClient } from "@supabase/supabase-js";
import { POST as authorizePOST } from "../app/api/websites/import-zip/authorize/route";
import { POST as importZipPOST } from "../app/api/websites/import-zip/route";
import { setTestClientOverride, resetTestClientOverride } from "../utils/supabase/server";

// 1. Load credentials
let envContent = "";
for (const envFile of [".env.local.production-backup", ".env.local", ".env.production.local"]) {
  if (fs.existsSync(envFile)) {
    envContent = fs.readFileSync(envFile, "utf8");
    break;
  }
}

const env: Record<string, string> = {};
envContent.split("\n").forEach((line) => {
  const idx = line.indexOf("=");
  if (idx > 0) {
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
    env[key] = val;
  }
});

const supabaseUrl = env.NEXT_PUBLIC_SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "";
const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const anonKey = env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "";

if (!supabaseUrl || !serviceKey) {
  console.error("Missing Supabase credentials for e2e tests.");
  process.exit(1);
}

const adminClient = createSupabaseDirectClient(supabaseUrl, serviceKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const anonClient = createSupabaseDirectClient(supabaseUrl, anonKey);

// Test tracking
interface TestResult {
  name: string;
  passed: boolean;
  error?: string;
}
const testResults: TestResult[] = [];

function assert(name: string, condition: boolean, message?: string) {
  if (condition) {
    console.log(`✅ PASS: ${name}`);
    testResults.push({ name, passed: true });
  } else {
    console.error(`❌ FAIL: ${name} - ${message || "Assertion failed"}`);
    testResults.push({ name, passed: false, error: message || "Assertion failed" });
  }
}

// Helper to create synthetic ZIP buffer
function createSyntheticZipBuffer(
  files: { path: string; content: Buffer | string; compression?: 0 | 8 }[]
): Buffer {
  const localHeaders: Buffer[] = [];
  const centralHeaders: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const filenameBuf = Buffer.from(file.path, "utf8");
    const contentBuf = Buffer.isBuffer(file.content)
      ? file.content
      : Buffer.from(file.content, "utf8");

    const method = file.compression ?? 0; // Store method 0 is fastest for large test buffers
    const compressed = contentBuf;

    // Local file header: 30 bytes
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0, 12);
    lh.writeUInt32LE(0, 14);
    lh.writeUInt32LE(compressed.length, 18);
    lh.writeUInt32LE(contentBuf.length, 22);
    lh.writeUInt16LE(filenameBuf.length, 26);
    lh.writeUInt16LE(0, 28);

    localHeaders.push(lh, filenameBuf, compressed);

    // Central directory header: 46 bytes
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(0, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(contentBuf.length, 24);
    cd.writeUInt16LE(filenameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);

    centralHeaders.push(cd, filenameBuf);
    offset += 30 + filenameBuf.length + compressed.length;
  }

  const cdOffset = offset;
  const cdSize = centralHeaders.reduce((sum, b) => sum + b.length, 0);

  // End of central directory: 22 bytes
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localHeaders, ...centralHeaders, eocd]);
}

async function runAllTests() {
  console.log("=========================================================");
  console.log("CODEAXYS ZIP DIRECT UPLOAD & IMPORT END-TO-END TEST SUITE");
  console.log("=========================================================\n");

  // 1. Identify active test user
  const { data: authUsers } = await adminClient.auth.admin.listUsers({ page: 1, perPage: 1 });
  const testUser = authUsers?.users?.[0];
  if (!testUser) {
    throw new Error("No test user found in auth.users");
  }
  console.log(`Using authenticated test user: ${testUser.email} (${testUser.id})\n`);

  // Mock server Supabase client for authenticated user
  const mockUserClient = {
    auth: {
      getUser: async () => ({ data: { user: testUser }, error: null }),
    },
    from: (table: string) => adminClient.from(table),
    storage: adminClient.storage,
  };

  // -------------------------------------------------------------
  // TEST GROUP 1: Security & Edge Case Gatekeeping
  // -------------------------------------------------------------
  console.log("--- TEST GROUP 1: Security & Edge Case Gatekeeping ---");

  // 1.1 Unauthenticated access rejected
  setTestClientOverride({
    auth: { getUser: async () => ({ data: { user: null }, error: null }) },
  });
  const unauthReq = new NextRequest("http://localhost:3000/api/websites/import-zip/authorize", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fileName: "site.zip", fileSize: 1000 }),
  });
  const unauthRes = await authorizePOST(unauthReq);
  assert("1.1 Authorize endpoint rejects unauthenticated requests with 401", unauthRes.status === 401);

  // 1.2 Invalid file type (.exe) rejected
  setTestClientOverride(mockUserClient, adminClient);
  const badExtReq = new NextRequest("http://localhost:3000/api/websites/import-zip/authorize", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fileName: "script.exe", fileSize: 1000 }),
  });
  const badExtRes = await authorizePOST(badExtReq);
  assert("1.2 Authorize endpoint rejects non-zip extensions with 400", badExtRes.status === 400);

  // 1.3 Exceeding 50 MB limit rejected
  const oversizeReq = new NextRequest("http://localhost:3000/api/websites/import-zip/authorize", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fileName: "massive.zip", fileSize: 52 * 1024 * 1024 }),
  });
  const oversizeRes = await authorizePOST(oversizeReq);
  const oversizeData = await oversizeRes.json();
  assert("1.3 Authorize endpoint rejects files > 50 MB with 400", oversizeRes.status === 400);
  assert("1.3 Returns explicit 50 MB limit message", oversizeData.error?.includes("50 MB maximum limit"));

  // 1.4 Tenant Isolation: Reject storage path belonging to other user
  const crossTenantReq = new NextRequest("http://localhost:3000/api/websites/import-zip", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      storagePath: "_temp_imports/00000000-0000-0000-0000-000000000000/site.zip",
      fileName: "site.zip",
    }),
  });
  const crossTenantRes = await importZipPOST(crossTenantReq);
  assert("1.4 Import endpoint rejects cross-tenant storage path with 403", crossTenantRes.status === 403);

  // 1.5 Path Traversal: Reject traversal in storagePath
  const traversalReq = new NextRequest("http://localhost:3000/api/websites/import-zip", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      storagePath: `_temp_imports/${testUser.id}/../../../etc/passwd.zip`,
      fileName: "site.zip",
    }),
  });
  const traversalRes = await importZipPOST(traversalReq);
  assert("1.5 Import endpoint rejects path traversal in storagePath with 403", traversalRes.status === 403);

  // -------------------------------------------------------------
  // TEST GROUP 2: Real deepswara.zip (8.6 MB) Direct Upload & Import
  // -------------------------------------------------------------
  console.log("\n--- TEST GROUP 2: Real deepswara.zip (8.6 MB) End-to-End ---");

  const deepswaraPath = "./tests/fixtures/deepswara.zip";
  if (!fs.existsSync(deepswaraPath)) {
    throw new Error(`File ${deepswaraPath} not found for testing.`);
  }
  const deepswaraBuffer = fs.readFileSync(deepswaraPath);
  const deepswaraSize = deepswaraBuffer.length;
  console.log(`Loaded deepswara.zip: ${(deepswaraSize / 1024 / 1024).toFixed(2)} MB (${deepswaraSize} bytes)`);

  // 2.1 Request authorization
  const authReq = new NextRequest("http://localhost:3000/api/websites/import-zip/authorize", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fileName: "deepswara.zip", fileSize: deepswaraSize }),
  });
  const authRes = await authorizePOST(authReq);
  const authData = await authRes.json();

  assert("2.1 Authorize returns 200 OK for deepswara.zip", authRes.status === 200);
  assert("2.1 Returns signedUrl and token", Boolean(authData.signedUrl && authData.token));
  assert("2.1 Returns temporary storage path scoped to user", authData.tempStoragePath?.startsWith(`_temp_imports/${testUser.id}/`));

  // 2.2 Upload directly to Supabase Storage via signed URL
  console.log("Uploading deepswara.zip directly to Supabase Storage via signed URL...");
  const uploadStartTime = Date.now();
  const { data: uploadResult, error: uploadErr } = await anonClient.storage
    .from("website-assets")
    .uploadToSignedUrl(authData.path, authData.token, deepswaraBuffer, {
      contentType: "application/zip",
      upsert: true,
    });
  const uploadDuration = ((Date.now() - uploadStartTime) / 1000).toFixed(2);
  console.log(`Upload completed in ${uploadDuration}s.`);

  assert("2.2 Direct storage upload succeeds with no error", !uploadErr && Boolean(uploadResult));

  // 2.3 Trigger import API with storagePath
  console.log("Triggering server import for uploaded storagePath...");
  const importStartTime = Date.now();
  const importReq = new NextRequest("http://localhost:3000/api/websites/import-zip", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      storagePath: authData.tempStoragePath,
      fileName: "deepswara.zip",
    }),
  });
  const importRes = await importZipPOST(importReq);
  const importData = await importRes.json();
  const importDuration = ((Date.now() - importStartTime) / 1000).toFixed(2);
  console.log(`Import processed in ${importDuration}s.`);

  assert("2.3 Import endpoint returns 200 OK", importRes.status === 200);
  assert("2.3 Import response indicates success", importData.success === true);
  assert("2.3 Generated website ID present", Boolean(importData.websiteId));
  assert("2.3 Total 44 files extracted and imported", importData.stats?.totalFiles === 44);
  assert("2.3 All 7 HTML pages detected", importData.stats?.htmlPagesCount === 7);
  assert("2.3 All 35 static asset files recorded", importData.stats?.assetFilesCount === 35);

  const websiteId = importData.websiteId;

  // 2.4 Verify database records
  const { data: webRow } = await adminClient.from("websites").select("*").eq("id", websiteId).single();
  assert("2.4 Website row created in public.websites", Boolean(webRow));
  assert("2.4 Title derived correctly", webRow?.title?.length > 0);

  const { data: pageRows } = await adminClient.from("website_pages").select("path").eq("website_id", websiteId);
  assert("2.4 Exactly 7 HTML page rows upserted in website_pages", pageRows?.length === 7);
  const pagePaths = pageRows?.map((p: { path: string }) => p.path) || [];
  assert("2.4 Contains index.html", pagePaths.includes("index.html"));
  assert("2.4 Contains about.html", pagePaths.includes("about.html"));
  assert("2.4 Contains classes.html", pagePaths.includes("classes.html"));

  // 2.5 Verify asset storage
  const { data: storageList } = await adminClient.storage.from("website-assets").list(`${websiteId}/files`, { limit: 100 });
  assert("2.5 Website assets stored in Supabase Storage", (storageList?.length || 0) > 0);

  // 2.6 Verify temp file cleanup
  const { data: tempCheck } = await adminClient.storage.from("website-assets").download(authData.tempStoragePath);
  assert("2.6 Temporary upload ZIP cleaned up from storage", !tempCheck);

  // 2.7 Verify publishing
  const { error: pubErr } = await adminClient.from("websites").update({ is_published: true }).eq("id", websiteId);
  assert("2.7 Website published successfully (is_published: true)", !pubErr);

  // Cleanup test website
  await adminClient.from("website_pages").delete().eq("website_id", websiteId);
  await adminClient.from("media_assets").delete().eq("website_id", websiteId);
  await adminClient.from("websites").delete().eq("id", websiteId);

  // -------------------------------------------------------------
  // TEST GROUP 3: Large ZIP > 10 MB (12 MB) Direct Upload & Import
  // -------------------------------------------------------------
  console.log("\n--- TEST GROUP 3: Large ZIP > 10 MB (12 MB) End-to-End ---");

  // Create 12 MB synthetic website archive (Store method 0)
  const dummyBinary12MB = Buffer.alloc(12 * 1024 * 1024, 0x42); // 12 MB dummy image
  const zip12MB = createSyntheticZipBuffer([
    { path: "index.html", content: `<!DOCTYPE html><html><head><title>Large Site 12MB</title></head><body><h1>Large 12MB Site</h1><img src="images/large.jpg" /></body></html>` },
    { path: "about.html", content: `<!DOCTYPE html><html><body><h1>About Large Site</h1></body></html>` },
    { path: "css/style.css", content: `body { background: #000; color: #fff; }` },
    { path: "images/large.jpg", content: dummyBinary12MB },
  ]);

  console.log(`Generated 12 MB test ZIP buffer: ${(zip12MB.length / 1024 / 1024).toFixed(2)} MB`);

  // Authorize 12MB
  const auth12Req = new NextRequest("http://localhost:3000/api/websites/import-zip/authorize", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fileName: "large-12mb.zip", fileSize: zip12MB.length }),
  });
  const auth12Res = await authorizePOST(auth12Req);
  const auth12Data = await auth12Res.json();
  assert("3.1 Authorize returns 200 OK for 12 MB archive", auth12Res.status === 200);

  // Upload 12MB
  console.log("Uploading 12 MB archive to Supabase Storage...");
  const up12Start = Date.now();
  const { error: up12Err } = await anonClient.storage
    .from("website-assets")
    .uploadToSignedUrl(auth12Data.path, auth12Data.token, zip12MB, {
      contentType: "application/zip",
      upsert: true,
    });
  console.log(`12 MB upload finished in ${((Date.now() - up12Start) / 1000).toFixed(2)}s.`);
  assert("3.2 12 MB direct storage upload succeeds with no error", !up12Err);

  // Import 12MB
  const imp12Req = new NextRequest("http://localhost:3000/api/websites/import-zip", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      storagePath: auth12Data.tempStoragePath,
      fileName: "large-12mb.zip",
    }),
  });
  const imp12Res = await importZipPOST(imp12Req);
  const imp12Data = await imp12Res.json();
  assert("3.3 12 MB import returns 200 OK", imp12Res.status === 200);
  assert("3.3 12 MB import succeeds with website ID", imp12Data.success === true && Boolean(imp12Data.websiteId));
  assert("3.3 12 MB import records 4 total files and 2 HTML pages", imp12Data.stats?.totalFiles === 4 && imp12Data.stats?.htmlPagesCount === 2);

  // Cleanup 12MB test site
  if (imp12Data.websiteId) {
    await adminClient.from("website_pages").delete().eq("website_id", imp12Data.websiteId);
    await adminClient.from("media_assets").delete().eq("website_id", imp12Data.websiteId);
    await adminClient.from("websites").delete().eq("id", imp12Data.websiteId);
  }

  // -------------------------------------------------------------
  // TEST GROUP 4: Near 50 MB Limit ZIP (46 MB) Direct Upload & Import
  // -------------------------------------------------------------
  console.log("\n--- TEST GROUP 4: Near 50 MB Limit ZIP (46 MB) End-to-End ---");

  // Create 46 MB synthetic website archive (Store method 0)
  const dummyBinary46MB = Buffer.alloc(46 * 1024 * 1024, 0x43); // 46 MB dummy asset
  const zip46MB = createSyntheticZipBuffer([
    { path: "index.html", content: `<!DOCTYPE html><html><head><title>Near 50MB Site</title></head><body><h1>Near 50MB Site</h1></body></html>` },
    { path: "portfolio.html", content: `<!DOCTYPE html><html><body><h1>Portfolio</h1></body></html>` },
    { path: "styles/theme.css", content: `h1 { font-family: sans-serif; }` },
    { path: "media/heavy-asset.bin", content: dummyBinary46MB },
  ]);

  console.log(`Generated 46 MB test ZIP buffer: ${(zip46MB.length / 1024 / 1024).toFixed(2)} MB`);

  // Authorize 46MB
  const auth46Req = new NextRequest("http://localhost:3000/api/websites/import-zip/authorize", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fileName: "near-50mb.zip", fileSize: zip46MB.length }),
  });
  const auth46Res = await authorizePOST(auth46Req);
  const auth46Data = await auth46Res.json();
  assert("4.1 Authorize returns 200 OK for 46 MB archive", auth46Res.status === 200);

  // Upload 46MB
  console.log("Uploading 46 MB archive to Supabase Storage...");
  const up46Start = Date.now();
  const { error: up46Err } = await anonClient.storage
    .from("website-assets")
    .uploadToSignedUrl(auth46Data.path, auth46Data.token, zip46MB, {
      contentType: "application/zip",
      upsert: true,
    });
  console.log(`46 MB upload finished in ${((Date.now() - up46Start) / 1000).toFixed(2)}s.`);
  assert("4.2 46 MB direct storage upload succeeds with no error", !up46Err);

  // Import 46MB
  const imp46Req = new NextRequest("http://localhost:3000/api/websites/import-zip", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      storagePath: auth46Data.tempStoragePath,
      fileName: "near-50mb.zip",
    }),
  });
  const imp46Res = await importZipPOST(imp46Req);
  const imp46Data = await imp46Res.json();
  assert("4.3 46 MB import returns 200 OK", imp46Res.status === 200);
  assert("4.3 46 MB import succeeds with website ID", imp46Data.success === true && Boolean(imp46Data.websiteId));
  assert("4.3 46 MB archive extracts and imports cleanly", imp46Data.stats?.totalFiles === 4);

  // Cleanup 46MB test site
  if (imp46Data.websiteId) {
    await adminClient.from("website_pages").delete().eq("website_id", imp46Data.websiteId);
    await adminClient.from("media_assets").delete().eq("website_id", imp46Data.websiteId);
    await adminClient.from("websites").delete().eq("id", imp46Data.websiteId);
  }

  // Reset override
  resetTestClientOverride();

  // -------------------------------------------------------------
  // Summary
  // -------------------------------------------------------------
  const total = testResults.length;
  const passed = testResults.filter((r) => r.passed).length;
  console.log(`\n========================================================`);
  console.log(`E2E TEST SUITE COMPLETE: ${passed}/${total} TESTS PASSED`);
  console.log(`========================================================`);

  if (passed !== total) {
    process.exit(1);
  }
}

runAllTests().catch((err) => {
  console.error("Test Suite Unhandled Exception:", err);
  process.exit(1);
});
