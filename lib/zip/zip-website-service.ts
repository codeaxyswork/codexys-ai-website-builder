import * as path from "path";
import { createAdminClient } from "@/utils/supabase/server";
import { extractStaticWebsiteZip, ZipExtractionResult } from "./zip-extractor";
import { getUserUsage } from "@/lib/billing";
import { invalidateUserCache } from "@/lib/cache";
import { invalidateCachedSiteData } from "@/lib/site-cache";
import { GeneratedFile } from "@/lib/types";

export interface ZipImportOptions {
  userId: string;
  zipBuffer: Buffer;
  originalFileName: string;
  websiteId?: string | null; // Optional: overwrite an existing website
  title?: string | null; // Optional: explicit website title
}

export interface ZipImportResponse {
  success: boolean;
  websiteId?: string;
  title?: string;
  slug?: string;
  files: GeneratedFile[];
  stats: {
    totalFiles: number;
    htmlPagesCount: number;
    cssFilesCount: number;
    jsFilesCount: number;
    assetFilesCount: number;
    totalSizeBytes: number;
  };
  warnings: { code: string; message: string; file?: string }[];
  errors: string[];
}

/**
 * Extracts title from index.html <title> tag, or falls back to file name.
 */
function extractTitleFromHtml(htmlContent: string, fallbackName: string): string {
  try {
    const match = htmlContent.match(/<title[^>]*>([^<]+)<\/title>/i);
    if (match && match[1] && match[1].trim()) {
      const clean = match[1].trim();
      return clean.length > 50 ? clean.substring(0, 47) + "..." : clean;
    }
  } catch {}

  const cleanBase = fallbackName.replace(/\.zip$/i, "").replace(/[^a-zA-Z0-9\s-_]/g, "").trim();
  if (cleanBase) {
    const capitalized = cleanBase.charAt(0).toUpperCase() + cleanBase.slice(1);
    return capitalized.length > 50 ? capitalized.substring(0, 47) + "..." : capitalized;
  }

  return "Imported Website";
}

/**
 * Imports a static website ZIP archive into Codeaxys:
 * 1. Validates and extracts archive safely in-memory.
 * 2. Enforces user plan website slot and storage quota limits.
 * 3. Creates/updates website record with design plan manifest.
 * 4. Stores all static assets (CSS, JS, images, fonts, etc.) in Supabase Storage.
 * 5. Upserts all HTML pages into `website_pages`.
 */
export async function importStaticWebsiteZip(
  options: ZipImportOptions
): Promise<ZipImportResponse> {
  const { userId, zipBuffer, originalFileName, websiteId, title: explicitTitle } = options;
  const adminClient = createAdminClient();

  // 1. Safe extraction and structure validation
  const extractionResult: ZipExtractionResult = extractStaticWebsiteZip(zipBuffer);

  if (!extractionResult.success || extractionResult.errors.length > 0) {
    return {
      success: false,
      files: [],
      stats: {
        totalFiles: 0,
        htmlPagesCount: 0,
        cssFilesCount: 0,
        jsFilesCount: 0,
        assetFilesCount: 0,
        totalSizeBytes: 0,
      },
      warnings: extractionResult.warnings,
      errors: extractionResult.errors,
    };
  }

  const { files, htmlPages, cssFiles, jsFiles, assetFiles, totalSize } = extractionResult;

  // 2. Validate user quotas (Websites and Storage limits)
  const usage = await getUserUsage(userId);
  if (usage) {
    // If creating a brand new website, check website slot limit
    if (!websiteId && usage.websites.used >= usage.websites.limit) {
      return {
        success: false,
        files: [],
        stats: {
          totalFiles: files.length,
          htmlPagesCount: htmlPages.length,
          cssFilesCount: cssFiles.length,
          jsFilesCount: jsFiles.length,
          assetFilesCount: assetFiles.length,
          totalSizeBytes: totalSize,
        },
        warnings: extractionResult.warnings,
        errors: [
          `You have reached the maximum website limit (${usage.websites.limit}) for your current plan. Please upgrade to import additional websites.`,
        ],
      };
    }

    // Check storage quota
    const projectedStorage = usage.storage.usedBytes + totalSize;
    if (projectedStorage > usage.storage.limitBytes) {
      return {
        success: false,
        files: [],
        stats: {
          totalFiles: files.length,
          htmlPagesCount: htmlPages.length,
          cssFilesCount: cssFiles.length,
          jsFilesCount: jsFiles.length,
          assetFilesCount: assetFiles.length,
          totalSizeBytes: totalSize,
        },
        warnings: extractionResult.warnings,
        errors: [
          `Importing this website (${(totalSize / 1024 / 1024).toFixed(1)}MB) would exceed your available storage limit (${(usage.storage.limitBytes / 1024 / 1024).toFixed(0)}MB).`,
        ],
      };
    }
  }

  // 3. Locate homepage and derive title
  const indexPage = htmlPages.find((p) => p.path === "index.html" || p.path === "index.htm") || htmlPages[0];
  const derivedTitle =
    explicitTitle && explicitTitle.trim()
      ? explicitTitle.trim().slice(0, 50)
      : extractTitleFromHtml(indexPage?.content || "", originalFileName);

  const baseSlug = derivedTitle
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "imported-site";
  const uniqueSuffix = Math.random().toString(36).substring(2, 7);
  const cleanSlug = `${baseSlug}-${uniqueSuffix}`;

  // 4. Ensure Supabase Storage bucket 'website-assets' is ready
  try {
    const { data: buckets } = await adminClient.storage.listBuckets();
    const bucketExists = buckets?.some((b: { name?: string; id?: string }) => b.name === "website-assets" || b.id === "website-assets");
    if (!bucketExists) {
      await adminClient.storage.createBucket("website-assets", { public: true });
    }
  } catch (err) {
    console.warn("Storage bucket auto-creation notice:", err);
  }

  // 5. Prepare text files for code editor and live preview
  const generatedFiles: GeneratedFile[] = [];

  for (const f of files) {
    if (f.isText && f.content !== undefined) {
      generatedFiles.push({
        path: f.path,
        content: f.content,
      });
    }
  }

  // Ensure index.html is in generatedFiles
  if (!generatedFiles.some((f) => f.path === "index.html")) {
    if (indexPage?.content) {
      generatedFiles.unshift({
        path: "index.html",
        content: indexPage.content,
      });
    }
  }

  // Find primary CSS and JS
  const primaryCss =
    cssFiles.find((f) => f.path.endsWith("style.css") || f.path.endsWith("styles.css"))?.content ||
    cssFiles[0]?.content ||
    "";
  const primaryJs =
    jsFiles.find((f) => f.path.endsWith("main.js") || f.path.endsWith("script.js") || f.path.endsWith("app.js"))
      ?.content ||
    jsFiles[0]?.content ||
    "";

  let targetWebsiteId = websiteId;
  let existingSlug: string | null = null;
  let existingPublishedSlug: string | null = null;

  // 6. Create or update website record
  if (targetWebsiteId) {
    // Verify ownership
    const { data: existingWeb, error: findErr } = await adminClient
      .from("websites")
      .select("id, user_id, slug, published_slug")
      .eq("id", targetWebsiteId)
      .eq("user_id", userId)
      .maybeSingle();

    if (findErr || !existingWeb) {
      return {
        success: false,
        files: [],
        stats: {
          totalFiles: files.length,
          htmlPagesCount: htmlPages.length,
          cssFilesCount: cssFiles.length,
          jsFilesCount: jsFiles.length,
          assetFilesCount: assetFiles.length,
          totalSizeBytes: totalSize,
        },
        warnings: extractionResult.warnings,
        errors: ["Website not found or access denied."],
      };
    }

    existingSlug = existingWeb.slug || null;
    existingPublishedSlug = existingWeb.published_slug || null;

    const fullPlan = {
      websiteType: "imported_static",
      brandIdentity: derivedTitle,
      _raw_files: generatedFiles,
      _import_meta: {
        importedAt: new Date().toISOString(),
        originalFileName,
        totalFiles: files.length,
        totalSizeBytes: totalSize,
        rootPrefix: extractionResult.rootPrefix,
      },
    };

    const { error: updateErr } = await adminClient
      .from("websites")
      .update({
        title: derivedTitle,
        prompt: `Imported static website: ${originalFileName}`,
        design_plan: fullPlan,
        updated_at: new Date().toISOString(),
      })
      .eq("id", targetWebsiteId)
      .eq("user_id", userId);

    if (updateErr) {
      return {
        success: false,
        files: [],
        stats: {
          totalFiles: files.length,
          htmlPagesCount: htmlPages.length,
          cssFilesCount: cssFiles.length,
          jsFilesCount: jsFiles.length,
          assetFilesCount: assetFiles.length,
          totalSizeBytes: totalSize,
        },
        warnings: extractionResult.warnings,
        errors: [`Failed to update website: ${updateErr.message}`],
      };
    }
  } else {
    // Create new website
    const fullPlan = {
      websiteType: "imported_static",
      brandIdentity: derivedTitle,
      _raw_files: generatedFiles,
      _import_meta: {
        importedAt: new Date().toISOString(),
        originalFileName,
        totalFiles: files.length,
        totalSizeBytes: totalSize,
        rootPrefix: extractionResult.rootPrefix,
      },
    };

    const { data: newWeb, error: createErr } = await adminClient
      .from("websites")
      .insert({
        user_id: userId,
        title: derivedTitle,
        slug: cleanSlug,
        prompt: `Imported static website: ${originalFileName}`,
        design_plan: fullPlan,
        is_published: false,
      })
      .select("id, slug")
      .single();

    if (createErr || !newWeb) {
      return {
        success: false,
        files: [],
        stats: {
          totalFiles: files.length,
          htmlPagesCount: htmlPages.length,
          cssFilesCount: cssFiles.length,
          jsFilesCount: jsFiles.length,
          assetFilesCount: assetFiles.length,
          totalSizeBytes: totalSize,
        },
        warnings: extractionResult.warnings,
        errors: [`Failed to create website: ${createErr?.message || "Database insert failed"}`],
      };
    }

    targetWebsiteId = newWeb.id;
  }

  // 7. Upload all assets (CSS, JS, images, fonts, icons, JSON, SVGs, etc.) to Supabase Storage
  // Storage key pattern: `${targetWebsiteId}/files/${relativePath}`
  const assetUploadPromises: Promise<void>[] = [];
  const mediaRowsToInsert: Array<{
    user_id: string;
    website_id: string;
    file_name: string;
    file_size_bytes: number;
    mime_type: string;
    storage_path: string;
    public_url: string;
  }> = [];

  for (const file of files) {
    const storagePath = `${targetWebsiteId}/files/${file.path}`;

    assetUploadPromises.push(
      adminClient.storage
        .from("website-assets")
        .upload(storagePath, file.data, {
          contentType: file.mimeType,
          upsert: true,
        })
        .then(({ error: uploadErr }: { error: { message: string } | null }) => {
          if (uploadErr) {
            console.warn(`Storage upload warning for '${file.path}':`, uploadErr.message);
          } else {
            const { data: pubData } = adminClient.storage
              .from("website-assets")
              .getPublicUrl(storagePath);

            mediaRowsToInsert.push({
              user_id: userId,
              website_id: targetWebsiteId || "",
              file_name: path.basename(file.path),
              file_size_bytes: file.size,
              mime_type: file.mimeType,
              storage_path: storagePath,
              public_url: pubData?.publicUrl || "",
            });
          }
        })
    );
  }

  // Run uploads in batches of 10 to avoid overwhelming connection pool
  const batchSize = 10;
  for (let i = 0; i < assetUploadPromises.length; i += batchSize) {
    await Promise.all(assetUploadPromises.slice(i, i + batchSize));
  }

  // Insert media metadata rows in bulk
  if (mediaRowsToInsert.length > 0) {
    try {
      await adminClient.from("media_assets").insert(mediaRowsToInsert);
    } catch (mediaErr) {
      console.warn("Media assets bulk insert notice:", mediaErr);
    }
  }

  // 8. Upsert all HTML pages in `website_pages`
  // Clean up any stale pages for this website first if re-importing
  try {
    await adminClient.from("website_pages").delete().eq("website_id", targetWebsiteId);
  } catch {}

  const pagesToInsert = htmlPages.map((hp) => {
    // If the page has its own inline styles or scripts, keep them; otherwise associate primary CSS/JS
    return {
      website_id: targetWebsiteId,
      user_id: userId,
      path: hp.path,
      html_content: hp.content || "",
      css_content: primaryCss || null,
      js_content: primaryJs || null,
    };
  });

  if (pagesToInsert.length > 0) {
    const { error: pagesErr } = await adminClient.from("website_pages").insert(pagesToInsert);
    if (pagesErr) {
      console.warn("Website pages insert error:", pagesErr.message);
    }
  }

  // Invalidate cache for this user and published site so updates reflect immediately
  invalidateUserCache(userId);
  if (existingSlug) invalidateCachedSiteData(existingSlug);
  if (existingPublishedSlug) invalidateCachedSiteData(existingPublishedSlug);

  return {
    success: true,
    websiteId: targetWebsiteId || undefined,
    title: derivedTitle,
    slug: existingPublishedSlug || existingSlug || cleanSlug,
    files: generatedFiles,
    stats: {
      totalFiles: files.length,
      htmlPagesCount: htmlPages.length,
      cssFilesCount: cssFiles.length,
      jsFilesCount: jsFiles.length,
      assetFilesCount: assetFiles.length,
      totalSizeBytes: totalSize,
    },
    warnings: extractionResult.warnings,
    errors: [],
  };
}
