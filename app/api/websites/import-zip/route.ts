import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/utils/supabase/server";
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
