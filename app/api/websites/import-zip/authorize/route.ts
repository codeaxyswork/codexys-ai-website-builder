import { NextRequest, NextResponse } from "next/server";
import * as path from "path";
import * as crypto from "crypto";
import { createClient, createAdminClient } from "@/utils/supabase/server";
import { getUserUsage } from "@/lib/billing";

export const maxDuration = 30;
export const dynamic = "force-dynamic";

const MAX_ZIP_SIZE_BYTES = 50 * 1024 * 1024; // 50 MB limit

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

    let body: { fileName?: unknown; fileSize?: unknown; websiteId?: unknown };
    try {
      body = (await req.json()) as { fileName?: unknown; fileSize?: unknown; websiteId?: unknown };
    } catch {
      return NextResponse.json(
        { error: "Invalid JSON request body." },
        { status: 400 }
      );
    }

    const { fileName, fileSize, websiteId } = body || {};

    if (!fileName || typeof fileName !== "string" || !fileName.toLowerCase().endsWith(".zip")) {
      return NextResponse.json(
        { error: "Invalid file format. Please upload a valid .zip archive." },
        { status: 400 }
      );
    }

    if (typeof fileSize !== "number" || fileSize <= 0 || fileSize > MAX_ZIP_SIZE_BYTES) {
      return NextResponse.json(
        {
          error:
            typeof fileSize === "number" && fileSize > MAX_ZIP_SIZE_BYTES
              ? `The ZIP file size exceeds the 50 MB maximum limit (received: ${(fileSize / (1024 * 1024)).toFixed(1)}MB).`
              : "Invalid file size.",
        },
        { status: 400 }
      );
    }

    // Validate quotas
    const usage = await getUserUsage(user.id);
    if (usage) {
      if (!websiteId && usage.websites.used >= usage.websites.limit) {
        return NextResponse.json(
          {
            error: `You have reached the maximum website limit (${usage.websites.limit}) for your current plan. Please upgrade to import additional websites.`,
          },
          { status: 400 }
        );
      }

      const projectedStorage = usage.storage.usedBytes + fileSize;
      if (projectedStorage > usage.storage.limitBytes) {
        return NextResponse.json(
          {
            error: `Importing this website (${(fileSize / 1024 / 1024).toFixed(1)}MB) would exceed your available storage limit (${(usage.storage.limitBytes / 1024 / 1024).toFixed(0)}MB).`,
          },
          { status: 400 }
        );
      }
    }

    const adminClient = createAdminClient();

    // Verify existing website ownership if updating
    if (websiteId) {
      const { data: existingWeb, error: findErr } = await adminClient
        .from("websites")
        .select("id")
        .eq("id", websiteId)
        .eq("user_id", user.id)
        .maybeSingle();

      if (findErr || !existingWeb) {
        return NextResponse.json(
          { error: "Website not found or access denied." },
          { status: 403 }
        );
      }
    }

    // Ensure storage bucket 'website-assets' exists
    try {
      const { data: buckets } = await adminClient.storage.listBuckets();
      const bucketExists = buckets?.some(
        (b: { name?: string; id?: string }) => b.name === "website-assets" || b.id === "website-assets"
      );
      if (!bucketExists) {
        await adminClient.storage.createBucket("website-assets", { public: true });
      }
    } catch (bucketErr) {
      console.warn("Storage bucket check warning:", bucketErr);
    }

    // Generate isolated, unguessable temporary path scoped to this user
    const randomToken = crypto.randomUUID();
    const sanitizedFileName = path.basename(fileName).replace(/[^a-zA-Z0-9.-]/g, "_");
    const tempStoragePath = `_temp_imports/${user.id}/${Date.now()}_${randomToken}_${sanitizedFileName}`;

    const { data: signData, error: signError } = await adminClient.storage
      .from("website-assets")
      .createSignedUploadUrl(tempStoragePath, { upsert: true });

    if (signError || !signData) {
      console.error("Storage createSignedUploadUrl error:", signError);
      return NextResponse.json(
        { error: signError?.message || "Failed to generate upload authorization." },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      signedUrl: signData.signedUrl,
      path: signData.path,
      token: signData.token,
      tempStoragePath: signData.path,
    });
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : "An unexpected error occurred during upload authorization.";
    console.error("ZIP Import Authorization Error:", err);
    return NextResponse.json({ error: errorMsg }, { status: 500 });
  }
}
