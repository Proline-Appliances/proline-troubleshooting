// Shared between the browser and the server: what a video stored in Stopgap
// looks like on its way from one to the other.
//
// Stopgap holds case files itself. Its SubmitCase request only has room for
// photos (base64 in the JSON body), so large files take a second route: the
// server asks Stopgap for a one-off upload address, the browser PUTs the file
// straight to it, and the case is then filed with a reference to what was
// uploaded. That reference is what puts the video under the case's Files tab.

/** Video types accepted for upload, here and in our own storage. */
export const VIDEO_TYPES = [
  "video/mp4",
  "video/quicktime",
  "video/x-m4v",
  "video/webm",
  "video/x-matroska",
  "video/3gpp",
];

/** Ours, and under Stopgap's own ceiling of 512 MB a file. */
export const MAX_VIDEO_BYTES = 500 * 1024 * 1024;

/** Stopgap's limit on photos and videos together, per case. */
export const MAX_CASE_FILES = 8;

/** A file already sitting in Stopgap's storage, waiting to be attached. */
export interface StopgapAttachment {
  blobId: string;
  /**
   * The name STOPGAP returned, not the customer's. Stopgap cleans the name up
   * and stores the file under the cleaned version; sending the original back
   * means the file is not found when the case is filed.
   */
  fileName: string;
  contentType: string;
}

/** What /api/stopgap-upload hands the browser. */
export interface StopgapUploadTicket extends StopgapAttachment {
  uploadUrl: string;
  requiredHeaders: Record<string, string>;
}

const isText = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= max;

/**
 * Read the attachments field of a submitted form. Anything malformed is
 * dropped rather than refused: a bad reference must not cost the customer the
 * case, and the ticket still carries our own link to the video.
 */
export function parseAttachments(raw: string): StopgapAttachment[] {
  if (!raw) return [];
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const out: StopgapAttachment[] = [];
  for (const item of list) {
    if (out.length >= MAX_CASE_FILES) break;
    if (!item || typeof item !== "object") continue;
    const { blobId, fileName, contentType } = item as Record<string, unknown>;
    if (!isText(blobId, 300) || !isText(fileName, 300)) continue;
    if (typeof contentType !== "string" || !VIDEO_TYPES.includes(contentType))
      continue;
    out.push({ blobId, fileName, contentType });
  }
  return out;
}
