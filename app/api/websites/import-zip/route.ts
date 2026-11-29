import { NextRequest, NextResponse } from "next/server";
import * as path from "path";
import { createClient, createAdminClient } from "@/utils/supabase/server";
import { importStaticWebsiteZip } from "@/lib/zip/zip-website-service";

export const maxDuration = 60; // Allow sufficient time for extraction and asset uploads
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const supabase = await createClient();

    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json(
        { error: "Authentication required to import websites." },
        { status: 401 }
      );
    }

    const contentType = req.headers.get("content-type") || "";

    // -------------------------------------------------------------
    // Path A: JSON Payload with direct Supabase Storage reference
    // Used for reliable uploads up to 50 MB avoiding Vercel payload limits
    // -------------------------------------------------------------
    if (contentType.includes("application/json")) {
      let body: { storagePath?: unknown; websiteId?: unknown; fileName?: unknown; title?: unknown };
      try {
        body = (await req.json()) as { storagePath?: unknown; websiteId?: unknown; fileName?: unknown; title?: unknown };
      } catch {
        return NextResponse.json(
          { error: "Invalid JSON request body." },
          { status: 400 }
        );
      }

      const { storagePath, websiteId, fileName, title } = body || {};

      if (!storagePath || typeof storagePath !== "string") {
        return NextResponse.json(
          { error: "Missing required 'storagePath' in request body." },
          { status: 400 }
        );
      }

      // Security & Tenant Isolation Check:
      // The temporary storage path must strictly be within this user's isolated temp directory
      const expectedUserPrefix = `_temp_imports/${user.id}/`;
      if (
        !storagePath.startsWith(expectedUserPrefix) ||
        !storagePath.toLowerCase().endsWith(".zip") ||
        storagePath.includes("..") ||
        storagePath.includes("\\")
      ) {
        return NextResponse.json(
          { error: "Access denied. Invalid or unauthorized storage path." },
          { status: 403 }
        );
      }

      const adminClient = createAdminClient();
      let zipBuffer: Buffer;

      try {
        const { data: fileData, error: downloadError } = await adminClient.storage
          .from("website-assets")
          .download(storagePath);

        if (downloadError || !fileData) {
          return NextResponse.json(
            {
              error: `Failed to retrieve uploaded archive from storage: ${downloadError?.message || "File not found"}`,
            },
            { status: 400 }
          );
        }

        const arrayBuffer = await fileData.arrayBuffer();
        zipBuffer = Buffer.from(arrayBuffer);
      } finally {
        // Guarantee cleanup of the temporary ZIP archive from storage
        try {
          await adminClient.storage.from("website-assets").remove([storagePath]);
        } catch (cleanErr) {
          console.warn("Notice: Failed to clean up temp ZIP file:", storagePath, cleanErr);
        }
      }

      const effectiveFileName = fileName && typeof fileName === "string" ? fileName : path.basename(storagePath);

      // Call safe import service
      const result = await importStaticWebsiteZip({
        userId: user.id,
        zipBuffer,
        originalFileName: effectiveFileName,
        websiteId: typeof websiteId === "string" ? websiteId : undefined,
        title: typeof title === "string" ? title : undefined,
      });

      if (!result.success || result.errors.length > 0) {
        return NextResponse.json(
          {
            error: result.errors[0] || "Failed to import website from ZIP archive.",
            errors: result.errors,
            warnings: result.warnings,
            stats: result.stats,
          },
          { status: 400 }
        );
      }

      return NextResponse.json({
        success: true,
        websiteId: result.websiteId,
        title: result.title,
        slug: result.slug,
        files: result.files,
        stats: result.stats,
        warnings: result.warnings,
      });
    }

    // -------------------------------------------------------------
    // Path B: Direct multipart/form-data upload (legacy / small test files)
    // -------------------------------------------------------------
    const formData = await req.formData();
    const file = formData.get("file") as File | null;
    const websiteId = (formData.get("websiteId") as string) || null;

    if (!file) {
      return NextResponse.json(
        { error: "No ZIP file provided for import." },
        { status: 400 }
      );
    }

    // Validate file extension and MIME type
    const lowerName = file.name.toLowerCase();
    if (!lowerName.endsWith(".zip")) {
      return NextResponse.json(
        { error: "Invalid file format. Please upload a valid .zip archive." },
        { status: 400 }
      );
    }

    // Convert file to Buffer
    const arrayBuffer = await file.arrayBuffer();
    const zipBuffer = Buffer.from(arrayBuffer);

    // Call safe import service
    const result = await importStaticWebsiteZip({
      userId: user.id,
      zipBuffer,
      originalFileName: file.name,
      websiteId: websiteId || undefined,
    });

    if (!result.success || result.errors.length > 0) {
      return NextResponse.json(
        {
          error: result.errors[0] || "Failed to import website from ZIP archive.",
          errors: result.errors,
          warnings: result.warnings,
          stats: result.stats,
        },
        { status: 400 }
      );
    }

    return NextResponse.json({
      success: true,
      websiteId: result.websiteId,
      title: result.title,
      slug: result.slug,
      files: result.files,
      stats: result.stats,
      warnings: result.warnings,
    });
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : "An unexpected error occurred during ZIP import.";
    console.error("ZIP Website Import API Error:", err);
    return NextResponse.json(
      { error: errorMsg },
      { status: 500 }
    );
  }
}
