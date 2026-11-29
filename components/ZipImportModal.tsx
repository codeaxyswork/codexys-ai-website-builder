"use client";

import React, { useState, useRef } from "react";
import {
  UploadCloud,
  FileArchive,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  Loader2,
  X,
  ArrowRight,
  ShieldCheck,
  FileCheck,
} from "lucide-react";
import { GeneratedFile } from "@/lib/types";

interface ZipImportModalProps {
  isOpen: boolean;
  onClose: () => void;
  onImportSuccess: (result: {
    websiteId: string;
    title: string;
    slug: string;
    files: GeneratedFile[];
  }) => void;
  currentWebsiteId?: string | null;
}

interface ImportStats {
  totalFiles: number;
  htmlPagesCount: number;
  cssFilesCount: number;
  jsFilesCount: number;
  assetFilesCount: number;
  totalSizeBytes: number;
}

export function ZipImportModal({
  isOpen,
  onClose,
  onImportSuccess,
  currentWebsiteId,
}: ZipImportModalProps) {
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<{ code: string; message: string; file?: string }[]>([]);
  const [stats, setStats] = useState<ImportStats | null>(null);
  const [importedData, setImportedData] = useState<{
    websiteId: string;
    title: string;
    slug: string;
    files: GeneratedFile[];
  } | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);

  if (!isOpen) return null;

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(true);
  };

  const handleDragLeave = () => {
    setIsDragging(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      handleFileSelected(e.dataTransfer.files[0]);
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      handleFileSelected(e.target.files[0]);
    }
  };

  const handleFileSelected = (file: File) => {
    setError(null);
    setWarnings([]);
    setStats(null);
    setImportedData(null);

    if (!file.name.toLowerCase().endsWith(".zip")) {
      setError("Please select a valid .zip archive file.");
      return;
    }

    if (file.size > 50 * 1024 * 1024) {
      setError("The ZIP file size exceeds the 50 MB maximum limit.");
      return;
    }

    setSelectedFile(file);
  };

  const handleUploadAndImport = async () => {
    if (!selectedFile || isUploading) return;

    setIsUploading(true);
    setUploadProgress(5);
    setError(null);
    setWarnings([]);

    try {
      // Step 1: Request authorized signed upload URL from Codeaxys API
      const authResponse = await fetch("/api/websites/import-zip/authorize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fileName: selectedFile.name,
          fileSize: selectedFile.size,
          websiteId: currentWebsiteId || null,
        }),
      });

      const authData = await authResponse.json();

      if (!authResponse.ok || !authData.success) {
        setError(authData.error || "Failed to authorize upload. Please check your plan limits.");
        setIsUploading(false);
        return;
      }

      setUploadProgress(15);

      // Step 2: Direct browser-to-Supabase Storage upload
      // Uploads directly to Supabase Storage, bypassing Vercel payload limit (4.5 MB)
      // and natively supporting up to 50 MB archives
      await new Promise<void>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("PUT", authData.signedUrl);
        xhr.setRequestHeader("x-upsert", "true");

        xhr.upload.onprogress = (event) => {
          if (event.lengthComputable && event.total > 0) {
            // Upload takes from 15% to 70% of total progress
            const uploadPercent = Math.min(55, Math.round((event.loaded / event.total) * 55));
            setUploadProgress(15 + uploadPercent);
          }
        };

        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            resolve();
          } else {
            reject(new Error(`Storage direct upload failed with status ${xhr.status}: ${xhr.statusText}`));
          }
        };

        xhr.onerror = () => reject(new Error("Network connection error during direct archive upload."));
        xhr.ontimeout = () => reject(new Error("Direct upload timed out. Please check your internet connection."));

        const formData = new FormData();
        formData.append("", selectedFile);
        xhr.send(formData);
      });

      setUploadProgress(75);

      // Step 3: Trigger server-side validation, extraction, and website import
      const response = await fetch("/api/websites/import-zip", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          storagePath: authData.tempStoragePath,
          websiteId: currentWebsiteId || null,
          fileName: selectedFile.name,
        }),
      });

      setUploadProgress(92);

      const data = await response.json();

      if (!response.ok || !data.success) {
        setError(data.error || data.errors?.[0] || "Failed to import ZIP website.");
        if (data.warnings) setWarnings(data.warnings);
        if (data.stats) setStats(data.stats);
        setIsUploading(false);
        return;
      }

      setUploadProgress(100);
      setStats(data.stats);
      if (data.warnings) setWarnings(data.warnings);

      setImportedData({
        websiteId: data.websiteId,
        title: data.title,
        slug: data.slug,
        files: data.files,
      });
    } catch (err: unknown) {
      console.error("ZIP Import Exception:", err);
      const message = err instanceof Error ? err.message : "An unexpected error occurred while uploading the ZIP archive.";
      setError(message);
    } finally {
      setIsUploading(false);
    }
  };

  const handleComplete = () => {
    if (importedData) {
      onImportSuccess(importedData);
      handleReset();
      onClose();
    }
  };

  const handleReset = () => {
    setSelectedFile(null);
    setIsUploading(false);
    setUploadProgress(0);
    setError(null);
    setWarnings([]);
    setStats(null);
    setImportedData(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  };

  const formatBytes = (bytes: number) => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs animate-in fade-in duration-200">
      <div className="relative w-full max-w-lg bg-white rounded-2xl shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-100 bg-slate-50/50">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-purple-600 text-white flex items-center justify-center shadow-xs">
              <FileArchive className="w-5 h-5" />
            </div>
            <div>
              <h3 className="font-extrabold text-slate-900 text-base">Import Static Website</h3>
              <p className="text-xs text-slate-500">Upload a ZIP archive with HTML, CSS, JS and assets</p>
            </div>
          </div>
          <button
            onClick={() => {
              handleReset();
              onClose();
            }}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Content Body */}
        <div className="p-6 overflow-y-auto space-y-5">
          {!importedData ? (
            <>
              {/* Drag & Drop Zone */}
              <div
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
                onClick={() => fileInputRef.current?.click()}
                className={`border-2 border-dashed rounded-xl p-8 text-center cursor-pointer transition-all flex flex-col items-center justify-center gap-3 ${
                  isDragging
                    ? "border-purple-600 bg-purple-50/60 scale-[0.99]"
                    : "border-slate-200 hover:border-purple-400 hover:bg-slate-50/60 bg-slate-50/30"
                }`}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".zip,application/zip,application/x-zip-compressed"
                  onChange={handleFileChange}
                  className="hidden"
                />

                <div className="w-12 h-12 rounded-2xl bg-purple-100 text-purple-600 flex items-center justify-center shadow-2xs">
                  <UploadCloud className="w-6 h-6" />
                </div>

                <div>
                  <p className="text-sm font-bold text-slate-800">
                    {selectedFile ? selectedFile.name : "Click to browse or drag & drop ZIP file"}
                  </p>
                  <p className="text-xs text-slate-500 mt-1">
                    Supports static HTML, CSS, JS, images, fonts and nested asset folders (up to 50 MB)
                  </p>
                </div>

                {selectedFile && (
                  <div className="flex items-center gap-2 px-3 py-1 bg-purple-50 border border-purple-200 text-purple-700 rounded-full text-xs font-semibold">
                    <FileCheck className="w-3.5 h-3.5" />
                    <span>{formatBytes(selectedFile.size)}</span>
                  </div>
                )}
              </div>

              {/* Upload Progress Bar */}
              {isUploading && (
                <div className="space-y-2">
                  <div className="flex justify-between text-xs font-semibold text-slate-700">
                    <span className="flex items-center gap-1.5">
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-purple-600" />
                      Extracting archive and uploading assets...
                    </span>
                    <span>{uploadProgress}%</span>
                  </div>
                  <div className="w-full h-2 bg-slate-100 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-purple-600 transition-all duration-300 rounded-full"
                      style={{ width: `${uploadProgress}%` }}
                    />
                  </div>
                </div>
              )}

              {/* Requirement Notes */}
              <div className="rounded-xl bg-slate-50 border border-slate-200/70 p-3.5 space-y-2">
                <div className="flex items-center gap-1.5 text-xs font-bold text-slate-800">
                  <ShieldCheck className="w-4 h-4 text-emerald-600" />
                  <span>ZIP Structure Requirements</span>
                </div>
                <ul className="text-xs text-slate-600 space-y-1 list-disc list-inside">
                  <li>Must contain an <code className="bg-slate-200 px-1 py-0.5 rounded font-mono text-[11px]">index.html</code> homepage file.</li>
                  <li>Nested folders (e.g. <code className="bg-slate-200 px-1 py-0.5 rounded font-mono text-[11px]">css/</code>, <code className="bg-slate-200 px-1 py-0.5 rounded font-mono text-[11px]">images/</code>) are preserved automatically.</li>
                  <li>Static websites only (server-side scripts like PHP are ignored).</li>
                </ul>
              </div>
            </>
          ) : (
            /* Success Summary View */
            <div className="space-y-4 animate-in fade-in duration-200">
              <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 flex items-start gap-3">
                <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5" />
                <div>
                  <h4 className="text-sm font-bold text-emerald-900">Website Extracted Successfully!</h4>
                  <p className="text-xs text-emerald-700 mt-0.5">
                    Your static website has been safely extracted and all assets are stored.
                  </p>
                </div>
              </div>

              {/* Statistics Grid */}
              {stats && (
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                  <div className="bg-slate-50 border border-slate-200 rounded-lg p-2.5 text-center">
                    <span className="text-xs text-slate-500 font-medium">Pages</span>
                    <p className="text-base font-extrabold text-slate-900">{stats.htmlPagesCount}</p>
                  </div>
                  <div className="bg-slate-50 border border-slate-200 rounded-lg p-2.5 text-center">
                    <span className="text-xs text-slate-500 font-medium">Stylesheets</span>
                    <p className="text-base font-extrabold text-slate-900">{stats.cssFilesCount}</p>
                  </div>
                  <div className="bg-slate-50 border border-slate-200 rounded-lg p-2.5 text-center">
                    <span className="text-xs text-slate-500 font-medium">Scripts</span>
                    <p className="text-base font-extrabold text-slate-900">{stats.jsFilesCount}</p>
                  </div>
                  <div className="bg-slate-50 border border-slate-200 rounded-lg p-2.5 text-center">
                    <span className="text-xs text-slate-500 font-medium">Assets</span>
                    <p className="text-base font-extrabold text-slate-900">{stats.assetFilesCount}</p>
                  </div>
                </div>
              )}

              <div className="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-xl p-3 flex items-center justify-between">
                <span className="font-semibold text-slate-700">Website Title:</span>
                <span className="font-bold text-purple-700 truncate max-w-[250px]">{importedData.title}</span>
              </div>
            </div>
          )}

          {/* Warnings Display */}
          {warnings.length > 0 && (
            <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 space-y-1.5">
              <div className="flex items-center gap-1.5 text-xs font-bold text-amber-900">
                <AlertTriangle className="w-4 h-4 text-amber-600" />
                <span>Notice</span>
              </div>
              <ul className="text-xs text-amber-800 space-y-1 list-disc list-inside">
                {warnings.map((w, idx) => (
                  <li key={idx}>{w.message}</li>
                ))}
              </ul>
            </div>
          )}

          {/* Errors Display */}
          {error && (
            <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 flex items-start gap-2.5">
              <XCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <div className="text-xs text-rose-800 font-medium leading-relaxed">{error}</div>
            </div>
          )}
        </div>

        {/* Modal Actions Footer */}
        <div className="flex items-center justify-end gap-2.5 px-6 py-4 border-t border-slate-100 bg-slate-50/50">
          {!importedData ? (
            <>
              <button
                type="button"
                onClick={() => {
                  handleReset();
                  onClose();
                }}
                disabled={isUploading}
                className="px-4 py-2 text-xs font-bold text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded-lg transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleUploadAndImport}
                disabled={!selectedFile || isUploading}
                className="px-5 py-2 text-xs font-bold text-white bg-purple-600 hover:bg-purple-700 disabled:opacity-50 disabled:hover:bg-purple-600 rounded-lg shadow-2xs hover:shadow-md transition-all flex items-center gap-2 cursor-pointer"
              >
                {isUploading ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Importing...</span>
                  </>
                ) : (
                  <>
                    <span>Extract & Import</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </>
                )}
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={handleComplete}
              className="w-full sm:w-auto px-6 py-2.5 text-xs font-bold text-white bg-purple-600 hover:bg-purple-700 rounded-lg shadow-sm hover:shadow-md transition-all flex items-center justify-center gap-2 cursor-pointer"
            >
              <span>Open in Website Builder & Preview</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
