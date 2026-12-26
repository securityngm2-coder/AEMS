import fs from "fs";
import path from "path";
import crypto from "crypto";
import { getUploadedFile, saveUploadedFile } from "./sqlStore.js";
import { isSqlMode, isSupabaseMode } from "./sqlConfig.js";
import { downloadFromStorage, uploadToStorage } from "./supabaseClient.js";

const UPLOAD_DIR = path.join(process.cwd(), "data", "uploads");
const LOCAL_INDEX_FILE = path.join(process.cwd(), "data", "uploaded_files.json");

interface UploadedFileRecord {
  fileId: string;
  fileName: string;
  mimeType: string;
  diskPath: string;
  url: string;
}

function ensureUploadDir() {
  if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

function readLocalIndex(): UploadedFileRecord[] {
  try {
    if (!fs.existsSync(LOCAL_INDEX_FILE)) return [];
    const parsed = JSON.parse(fs.readFileSync(LOCAL_INDEX_FILE, "utf-8"));
    return Array.isArray(parsed) ? (parsed as UploadedFileRecord[]) : [];
  } catch {
    return [];
  }
}

function writeLocalIndex(record: UploadedFileRecord) {
  fs.mkdirSync(path.dirname(LOCAL_INDEX_FILE), { recursive: true });
  const rows = readLocalIndex().filter((r) => r.fileId !== record.fileId);
  rows.push(record);
  fs.writeFileSync(LOCAL_INDEX_FILE, JSON.stringify(rows, null, 2), "utf-8");
}

export async function saveLocalUpload(opts: {
  filename: string;
  mimeType: string;
  base64Data: string;
}): Promise<{ fileId: string; url: string; viewUrl: string; fileName: string }> {
  const fileId = `local-${crypto.randomUUID()}`;
  if (isSupabaseMode()) {
    const ext = path.extname(opts.filename) || "";
    const storagePath = `${fileId}${ext}`;
    const url = await uploadToStorage(storagePath, Buffer.from(opts.base64Data, "base64"), opts.mimeType);
    await saveUploadedFile({
      fileId,
      fileName: opts.filename,
      mimeType: opts.mimeType,
      diskPath: storagePath,
      url,
    });
    return { fileId, url, viewUrl: url, fileName: opts.filename };
  }

  ensureUploadDir();
  const ext = path.extname(opts.filename) || "";
  const diskName = `${fileId}${ext}`;
  const diskPath = path.join(UPLOAD_DIR, diskName);
  fs.writeFileSync(diskPath, Buffer.from(opts.base64Data, "base64"));
  const viewUrl = `/api/file/view?id=${encodeURIComponent(fileId)}`;
  const record: UploadedFileRecord = {
    fileId,
    fileName: opts.filename,
    mimeType: opts.mimeType,
    diskPath,
    url: viewUrl,
  };

  if (isSqlMode()) {
    await saveUploadedFile(record);
  } else {
    writeLocalIndex(record);
  }
  return { fileId, url: viewUrl, viewUrl, fileName: opts.filename };
}

export async function readLocalUpload(fileId: string): Promise<{
  bytes: Uint8Array;
  contentType: string;
  fileName: string;
} | null> {
  const record =
    isSupabaseMode() || isSqlMode()
      ? await getUploadedFile(fileId)
      : readLocalIndex().find((r) => r.fileId === fileId) || null;
  if (!record) return null;
  if (isSupabaseMode() && record.diskPath) {
    const remote = await downloadFromStorage(record.diskPath);
    if (!remote) return null;
    return { bytes: remote.bytes, contentType: remote.contentType || record.mimeType, fileName: record.fileName };
  }
  if (!record.diskPath || !fs.existsSync(record.diskPath)) return null;
  const bytes = new Uint8Array(fs.readFileSync(record.diskPath));
  return { bytes, contentType: record.mimeType || "application/octet-stream", fileName: record.fileName };
}
