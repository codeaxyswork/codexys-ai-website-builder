import * as zlib from "zlib";
import * as path from "path";

export interface ExtractedZipFile {
  path: string; // Relative path, e.g. "index.html", "css/style.css", "images/logo.png"
  data: Buffer; // Raw binary data
  size: number; // File size in bytes
  isText: boolean; // True if HTML, CSS, JS, SVG, JSON, TXT, etc.
  content?: string; // UTF-8 text content if isText is true
  mimeType: string; // Inferred MIME type
}

export interface ZipValidationWarning {
  code: string;
  message: string;
  file?: string;
}

export interface ZipExtractionResult {
  success: boolean;
  files: ExtractedZipFile[];
  htmlPages: ExtractedZipFile[];
  cssFiles: ExtractedZipFile[];
  jsFiles: ExtractedZipFile[];
  assetFiles: ExtractedZipFile[];
  rootPrefix: string;
  totalSize: number;
  totalCount: number;
  warnings: ZipValidationWarning[];
  errors: string[];
}

export interface ZipExtractorOptions {
  maxFileSize?: number; // Max total uncompressed size in bytes (default: 100MB)
  maxSingleFileSize?: number; // Max size of a single file in bytes (default: 25MB)
  maxEntries?: number; // Max entries in archive (default: 1000)
  maxCompressionRatio?: number; // Max compression ratio (default: 100)
}

const DEFAULT_OPTIONS: Required<ZipExtractorOptions> = {
  maxFileSize: 100 * 1024 * 1024, // 100MB
  maxSingleFileSize: 25 * 1024 * 1024, // 25MB
  maxEntries: 1000,
  maxCompressionRatio: 100,
};

// Forbidden extensions that could pose security risks or executable exploits
const FORBIDDEN_EXTENSIONS = new Set([
  ".exe",
  ".bin",
  ".sh",
  ".bash",
  ".bat",
  ".cmd",
  ".com",
  ".vbs",
  ".vbe",
  ".msi",
  ".dll",
  ".so",
  ".dylib",
  ".cgi",
  ".pl",
  ".py",
  ".rb",
]);

// Server-side scripts that cannot execute on static hosting
const SERVER_SIDE_SCRIPT_EXTENSIONS = new Set([
  ".php",
  ".phtml",
  ".php3",
  ".php4",
  ".php5",
  ".phps",
  ".asp",
  ".aspx",
  ".jsp",
  ".jspx",
  ".cfm",
  ".cgi",
]);

const MIME_MAP: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".eot": "application/vnd.ms-fontobject",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".map": "application/json",
};

export function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_MAP[ext] || "application/octet-stream";
}

export function isTextFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return (
    ext === ".html" ||
    ext === ".htm" ||
    ext === ".css" ||
    ext === ".js" ||
    ext === ".mjs" ||
    ext === ".json" ||
    ext === ".svg" ||
    ext === ".txt" ||
    ext === ".xml" ||
    ext === ".map"
  );
}

/**
 * Safely parses and extracts a ZIP buffer in memory without writing to disk.
 * Enforces zip slip prevention, zip bomb defense, root directory normalization,
 * and static asset classification.
 */
export function extractStaticWebsiteZip(
  zipBuffer: Buffer,
  userOptions?: ZipExtractorOptions
): ZipExtractionResult {
  const options = { ...DEFAULT_OPTIONS, ...userOptions };
  const warnings: ZipValidationWarning[] = [];
  const errors: string[] = [];

  if (!zipBuffer || zipBuffer.length < 22) {
    return {
      success: false,
      files: [],
      htmlPages: [],
      cssFiles: [],
      jsFiles: [],
      assetFiles: [],
      rootPrefix: "",
      totalSize: 0,
      totalCount: 0,
      warnings,
      errors: ["Invalid or empty ZIP archive provided."],
    };
  }

  // 1. Locate End of Central Directory (EOCD) record
  let eocdOffset = -1;
  const maxScan = Math.min(zipBuffer.length, 65557 + 22);
  for (let i = zipBuffer.length - 22; i >= zipBuffer.length - maxScan; i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }

  if (eocdOffset === -1) {
    return {
      success: false,
      files: [],
      htmlPages: [],
      cssFiles: [],
      jsFiles: [],
      assetFiles: [],
      rootPrefix: "",
      totalSize: 0,
      totalCount: 0,
      warnings,
      errors: ["Corrupted ZIP file: End of Central Directory signature (0x06054b50) not found."],
    };
  }

  // 2. Parse EOCD values
  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  if (totalEntries > options.maxEntries) {
    return {
      success: false,
      files: [],
      htmlPages: [],
      cssFiles: [],
      jsFiles: [],
      assetFiles: [],
      rootPrefix: "",
      totalSize: 0,
      totalCount: 0,
      warnings,
      errors: [
        `ZIP archive contains ${totalEntries} entries, exceeding the maximum allowed limit of ${options.maxEntries} files.`,
      ],
    };
  }

  if (cdOffset + cdSize > zipBuffer.length) {
    return {
      success: false,
      files: [],
      htmlPages: [],
      cssFiles: [],
      jsFiles: [],
      assetFiles: [],
      rootPrefix: "",
      totalSize: 0,
      totalCount: 0,
      warnings,
      errors: ["Corrupted ZIP file: Central Directory offset is out of bounds."],
    };
  }

  // 3. Iterate Central Directory entries
  interface RawEntry {
    rawPath: string;
    compressionMethod: number;
    compressedSize: number;
    uncompressedSize: number;
    localHeaderOffset: number;
  }

  const rawEntries: RawEntry[] = [];
  let curr = cdOffset;

  for (let e = 0; e < totalEntries; e++) {
    if (curr + 46 > zipBuffer.length) {
      errors.push("Premature end of Central Directory entries.");
      break;
    }

    const sig = zipBuffer.readUInt32LE(curr);
    if (sig !== 0x02014b50) {
      errors.push(`Invalid Central Directory header signature (expected 0x02014b50, got 0x${sig.toString(16)}).`);
      break;
    }

    const flags = zipBuffer.readUInt16LE(curr + 8);
    const method = zipBuffer.readUInt16LE(curr + 10);
    const compSize = zipBuffer.readUInt32LE(curr + 20);
    const uncompSize = zipBuffer.readUInt32LE(curr + 24);
    const nameLen = zipBuffer.readUInt16LE(curr + 28);
    const extraLen = zipBuffer.readUInt16LE(curr + 30);
    const commentLen = zipBuffer.readUInt16LE(curr + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(curr + 42);

    if (curr + 46 + nameLen > zipBuffer.length) {
      errors.push("Filename length extends beyond buffer boundaries.");
      break;
    }

    const isUtf8 = (flags & 0x0800) !== 0;
    const nameBuf = zipBuffer.subarray(curr + 46, curr + 46 + nameLen);
    const rawName = isUtf8 ? nameBuf.toString("utf8") : nameBuf.toString("latin1");

    rawEntries.push({
      rawPath: rawName,
      compressionMethod: method,
      compressedSize: compSize,
      uncompressedSize: uncompSize,
      localHeaderOffset,
    });

    curr += 46 + nameLen + extraLen + commentLen;
  }

  if (errors.length > 0) {
    return {
      success: false,
      files: [],
      htmlPages: [],
      cssFiles: [],
      jsFiles: [],
      assetFiles: [],
      rootPrefix: "",
      totalSize: 0,
      totalCount: 0,
      warnings,
      errors,
    };
  }

  // 4. Validate and Decompress Entries
  let cumulativeUncompressedBytes = 0;
  const extractedFiles: { rawPath: string; data: Buffer; size: number }[] = [];

  for (const entry of rawEntries) {
    const rawPath = entry.rawPath.replace(/\\/g, "/").trim();

    // Skip directory entries
    if (rawPath.endsWith("/") || rawPath.endsWith("\\")) {
      continue;
    }

    // Ignore macOS system and metadata files
    if (
      rawPath.includes("__MACOSX/") ||
      rawPath.startsWith("__MACOSX") ||
      rawPath.endsWith("/.DS_Store") ||
      rawPath === ".DS_Store" ||
      rawPath.endsWith("/Thumbs.db") ||
      rawPath === "Thumbs.db"
    ) {
      continue;
    }

    // Security Check: Path Traversal / Zip Slip
    if (
      rawPath.includes("../") ||
      rawPath.includes("..\\") ||
      rawPath.startsWith("/") ||
      rawPath.startsWith("\\") ||
      /^[a-zA-Z]:/.test(rawPath) ||
      rawPath.includes("\0")
    ) {
      errors.push(`Security violation: Malicious path traversal entry detected ('${rawPath}'). Extraction blocked.`);
      return {
        success: false,
        files: [],
        htmlPages: [],
        cssFiles: [],
        jsFiles: [],
        assetFiles: [],
        rootPrefix: "",
        totalSize: 0,
        totalCount: 0,
        warnings,
        errors,
      };
    }

    const ext = path.extname(rawPath).toLowerCase();

    // Security Check: Forbidden Executable Binaries
    if (FORBIDDEN_EXTENSIONS.has(ext)) {
      errors.push(
        `Security violation: Executable or binary file '${rawPath}' is not permitted in static website hosting.`
      );
      return {
        success: false,
        files: [],
        htmlPages: [],
        cssFiles: [],
        jsFiles: [],
        assetFiles: [],
        rootPrefix: "",
        totalSize: 0,
        totalCount: 0,
        warnings,
        errors,
      };
    }

    // Warning: Server-Side Scripts (PHP, ASP, JSP, etc.)
    if (SERVER_SIDE_SCRIPT_EXTENSIONS.has(ext)) {
      warnings.push({
        code: "SERVER_SIDE_CODE_DETECTED",
        message: `File '${rawPath}' is a server-side script (${ext}). Codeaxys provides static edge hosting; server-side execution is disabled.`,
        file: rawPath,
      });
      // Do not execute or serve executable server-side scripts
      continue;
    }

    // Security Check: Zip Bomb Protection
    if (entry.uncompressedSize > options.maxSingleFileSize) {
      errors.push(
        `File '${rawPath}' size (${(entry.uncompressedSize / 1024 / 1024).toFixed(1)}MB) exceeds the maximum single file limit (${(options.maxSingleFileSize / 1024 / 1024).toFixed(1)}MB).`
      );
      return {
        success: false,
        files: [],
        htmlPages: [],
        cssFiles: [],
        jsFiles: [],
        assetFiles: [],
        rootPrefix: "",
        totalSize: 0,
        totalCount: 0,
        warnings,
        errors,
      };
    }

    if (entry.compressedSize > 0) {
      const ratio = entry.uncompressedSize / entry.compressedSize;
      if (ratio > options.maxCompressionRatio) {
        errors.push(
          `Security violation: Suspicious compression ratio (${ratio.toFixed(0)}:1) for file '${rawPath}'. Potential ZIP bomb prevented.`
        );
        return {
          success: false,
          files: [],
          htmlPages: [],
          cssFiles: [],
          jsFiles: [],
          assetFiles: [],
          rootPrefix: "",
          totalSize: 0,
          totalCount: 0,
          warnings,
          errors,
        };
      }
    }

    cumulativeUncompressedBytes += entry.uncompressedSize;
    if (cumulativeUncompressedBytes > options.maxFileSize) {
      errors.push(
        `Total uncompressed website size exceeds the maximum limit of ${(options.maxFileSize / 1024 / 1024).toFixed(0)}MB.`
      );
      return {
        success: false,
        files: [],
        htmlPages: [],
        cssFiles: [],
        jsFiles: [],
        assetFiles: [],
        rootPrefix: "",
        totalSize: 0,
        totalCount: 0,
        warnings,
        errors,
      };
    }

    // Read Local File Header
    const locOffset = entry.localHeaderOffset;
    if (locOffset + 30 > zipBuffer.length) {
      errors.push(`Local header offset for '${rawPath}' is out of bounds.`);
      break;
    }

    const localSig = zipBuffer.readUInt32LE(locOffset);
    if (localSig !== 0x04034b50) {
      errors.push(`Invalid local file header signature for '${rawPath}'.`);
      break;
    }

    const localNameLen = zipBuffer.readUInt16LE(locOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(locOffset + 28);
    const dataOffset = locOffset + 30 + localNameLen + localExtraLen;

    if (dataOffset + entry.compressedSize > zipBuffer.length) {
      errors.push(`File data for '${rawPath}' extends beyond buffer boundaries.`);
      break;
    }

    const compressedSlice = zipBuffer.subarray(dataOffset, dataOffset + entry.compressedSize);
    let decompressed: Buffer;

    try {
      if (entry.compressionMethod === 0) {
        // Stored (uncompressed)
        decompressed = Buffer.from(compressedSlice);
      } else if (entry.compressionMethod === 8) {
        // Deflated
        decompressed = zlib.inflateRawSync(compressedSlice, {
          maxOutputLength: options.maxSingleFileSize,
        });
      } else {
        warnings.push({
          code: "UNSUPPORTED_COMPRESSION",
          message: `Compression method ${entry.compressionMethod} for file '${rawPath}' is unsupported. Skipped.`,
          file: rawPath,
        });
        continue;
      }
    } catch (decompErr: unknown) {
      const msg = decompErr instanceof Error ? decompErr.message : String(decompErr);
      errors.push(`Failed to decompress file '${rawPath}': ${msg}`);
      break;
    }

    extractedFiles.push({
      rawPath,
      data: decompressed,
      size: decompressed.length,
    });
  }

  if (errors.length > 0) {
    return {
      success: false,
      files: [],
      htmlPages: [],
      cssFiles: [],
      jsFiles: [],
      assetFiles: [],
      rootPrefix: "",
      totalSize: 0,
      totalCount: 0,
      warnings,
      errors,
    };
  }

  // 5. Detect Website Root & Homepage ('index.html')
  // We locate all files that match index.html / index.htm (case-insensitive)
  const indexCandidates = extractedFiles.filter((f) => {
    const base = path.basename(f.rawPath).toLowerCase();
    return base === "index.html" || base === "index.htm";
  });

  if (indexCandidates.length === 0) {
    return {
      success: false,
      files: [],
      htmlPages: [],
      cssFiles: [],
      jsFiles: [],
      assetFiles: [],
      rootPrefix: "",
      totalSize: 0,
      totalCount: 0,
      warnings,
      errors: [
        "The ZIP file does not contain an 'index.html' homepage. A static website must include an index.html file to be published.",
      ],
    };
  }

  // Pick the shallowest index.html (fewest path segments)
  indexCandidates.sort((a, b) => {
    const depthA = a.rawPath.split("/").length;
    const depthB = b.rawPath.split("/").length;
    return depthA - depthB;
  });

  const primaryIndex = indexCandidates[0];
  const lastSlash = primaryIndex.rawPath.lastIndexOf("/");
  const detectedRootPrefix = lastSlash !== -1 ? primaryIndex.rawPath.substring(0, lastSlash + 1) : "";

  // 6. Normalize relative paths by stripping rootPrefix
  const normalizedFiles: ExtractedZipFile[] = [];

  for (const item of extractedFiles) {
    let cleanPath = item.rawPath;
    if (detectedRootPrefix && cleanPath.startsWith(detectedRootPrefix)) {
      cleanPath = cleanPath.substring(detectedRootPrefix.length);
    } else if (detectedRootPrefix) {
      // If a file is outside the detected root folder, still preserve it with leading slash trimmed
      cleanPath = cleanPath.replace(/^\/+/, "");
    }

    cleanPath = cleanPath.replace(/^\/+/, "").trim();
    if (!cleanPath) continue;

    const isText = isTextFile(cleanPath);
    const mimeType = getMimeType(cleanPath);
    let textContent: string | undefined = undefined;

    if (isText) {
      try {
        textContent = item.data.toString("utf8");
      } catch {
        textContent = undefined;
      }
    }

    normalizedFiles.push({
      path: cleanPath,
      data: item.data,
      size: item.size,
      isText,
      content: textContent,
      mimeType,
    });
  }

  // Sort: index.html first, then other HTML, then CSS, JS, assets
  normalizedFiles.sort((a, b) => {
    if (a.path === "index.html" || a.path === "index.htm") return -1;
    if (b.path === "index.html" || b.path === "index.htm") return 1;
    return a.path.localeCompare(b.path);
  });

  const htmlPages = normalizedFiles.filter((f) => f.path.endsWith(".html") || f.path.endsWith(".htm"));
  const cssFiles = normalizedFiles.filter((f) => f.path.endsWith(".css"));
  const jsFiles = normalizedFiles.filter((f) => f.path.endsWith(".js") || f.path.endsWith(".mjs"));
  const assetFiles = normalizedFiles.filter(
    (f) => !f.path.endsWith(".html") && !f.path.endsWith(".htm") && !f.path.endsWith(".css") && !f.path.endsWith(".js")
  );

  const totalSize = normalizedFiles.reduce((acc, f) => acc + f.size, 0);

  return {
    success: true,
    files: normalizedFiles,
    htmlPages,
    cssFiles,
    jsFiles,
    assetFiles,
    rootPrefix: detectedRootPrefix,
    totalSize,
    totalCount: normalizedFiles.length,
    warnings,
    errors: [],
  };
}
