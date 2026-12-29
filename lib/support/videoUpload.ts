"use client";

import { uploadPresigned } from "@vercel/blob/client";
import { apiUrl } from "@/lib/apiBase";
import type {
  StopgapAttachment,
  StopgapUploadTicket,
} from "@/lib/support/stopgapUpload";

// Uploading video from the browser straight to blob storage.
//
// It starts the moment the customer picks the file, not at submit: a large clip
// takes minutes, and making someone stare at a spinner on the final screen is
// how you lose the ticket they already did the work for. They carry on
// answering questions while it uploads in the background.
//
// Each clip goes to two places at once. Our own storage gives the agent a link
// in the case text; Stopgap's storage puts the file under the case's Files tab,
// so it is on record with the case. Either one alone is enough for the agent to
// see the video, so one failing does not fail the upload.

export type VideoStatus = "uploading" | "done" | "failed";

export interface VideoUpload {
  name: string;
  size: number;
  status: VideoStatus;
  /** 0-100 while uploading. */
  progress: number;
  /** Set once the upload finishes — this is what the agent clicks. */
  url?: string;
  /** Set when the clip also reached Stopgap, to be attached when the case is filed. */
  stopgap?: StopgapAttachment;
}

export interface VideoResult {
  url?: string;
  stopgap?: StopgapAttachment;
}

export const isVideo = (f: File): boolean => f.type.startsWith("video/");

export async function uploadVideo(
  file: File,
  onProgress: (percentage: number) => void,
): Promise<VideoResult> {
  // One bar for both uploads: the average of whichever are still alive, so a
  // failed leg doesn't hold the bar at half forever.
  const legs = { link: 0, stopgap: 0 };
  const dead = { link: false, stopgap: false };
  const report = () => {
    const alive = (["link", "stopgap"] as const).filter((k) => !dead[k]);
    if (alive.length === 0) return;
    onProgress(
      Math.round(alive.reduce((sum, k) => sum + legs[k], 0) / alive.length),
    );
  };
  const track = (leg: "link" | "stopgap") => (percentage: number) => {
    legs[leg] = percentage;
    report();
  };
  const lost = (leg: "link" | "stopgap") => (e: unknown) => {
    dead[leg] = true;
    report();
    throw e;
  };

  const [link, stopgap] = await Promise.allSettled([
    uploadForLink(file, track("link")).catch(lost("link")),
    uploadToStopgap(file, track("stopgap")).catch(lost("stopgap")),
  ]);

  if (link.status === "rejected")
    console.error("[upload] video link upload failed:", link.reason);
  if (stopgap.status === "rejected")
    console.error("[upload] video upload to Stopgap failed:", stopgap.reason);
  if (link.status === "rejected" && stopgap.status === "rejected")
    throw link.reason;

  return {
    url: link.status === "fulfilled" ? link.value : undefined,
    stopgap: stopgap.status === "fulfilled" ? stopgap.value : undefined,
  };
}

/** Our own storage: the link the agent clicks in the case text. */
async function uploadForLink(
  file: File,
  onProgress: (percentage: number) => void,
): Promise<string> {
  const safe = file.name.replace(/[^\w.-]+/g, "_").slice(-80);
  const result = await uploadPresigned(`support-video/${Date.now()}-${safe}`, file, {
    access: "private",
    handleUploadUrl: apiUrl("/api/video-upload"),
    contentType: file.type || "video/mp4",
    onUploadProgress: ({ percentage }) => onProgress(percentage),
  });
  // The storage URL is private and answers 403, so the ticket gets our own
  // link, which signs a fresh one each time an agent opens it.
  return apiUrl(`/api/video/${result.pathname.split("/").map(encodeURIComponent).join("/")}`);
}

/**
 * Stopgap's storage: what puts the file under the case's Files tab.
 *
 * The server asks Stopgap for a one-off address (that call needs the API key),
 * then the bytes go from here straight to it. The address is good for an hour.
 */
async function uploadToStopgap(
  file: File,
  onProgress: (percentage: number) => void,
): Promise<StopgapAttachment> {
  const contentType = file.type || "video/mp4";
  const res = await fetch(apiUrl("/api/stopgap-upload"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      fileName: file.name,
      contentType,
      sizeBytes: file.size,
    }),
  });
  if (!res.ok) throw new Error(`upload address refused (${res.status})`);
  const ticket = (await res.json()) as StopgapUploadTicket;

  // XMLHttpRequest, not fetch: fetch can't report upload progress.
  await new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", ticket.uploadUrl);
    const headers = { ...ticket.requiredHeaders };
    if (!Object.keys(headers).some((h) => h.toLowerCase() === "content-type"))
      headers["Content-Type"] = contentType;
    for (const [name, value] of Object.entries(headers))
      xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress((e.loaded / e.total) * 100);
    };
    xhr.onload = () =>
      xhr.status >= 200 && xhr.status < 300
        ? resolve()
        : reject(new Error(`storage answered ${xhr.status}`));
    xhr.onerror = () => reject(new Error("network error during upload"));
    xhr.onabort = () => reject(new Error("upload aborted"));
    xhr.send(file);
  });
  onProgress(100);

  // The name Stopgap gave back, never the customer's: the file is stored under
  // Stopgap's cleaned-up version and is not found under any other.
  return {
    blobId: ticket.blobId,
    fileName: ticket.fileName,
    contentType: ticket.contentType,
  };
}

/** The clips that reached Stopgap and can be attached to the case. */
export function stopgapAttachments(videos: VideoUpload[]): StopgapAttachment[] {
  return videos.flatMap((v) =>
    v.status === "done" && v.stopgap ? [v.stopgap] : [],
  );
}

/** The agent-facing block naming each video and where to watch it. */
export function videoLinksNote(videos: VideoUpload[]): string {
  if (videos.length === 0) return "";
  const lines = ["", "VIDEO FROM THE CUSTOMER"];
  for (const v of videos) {
    if (v.status === "done" && v.url) {
      lines.push(`- ${v.name}`, `  ${v.url}`);
    } else if (v.status === "done" && v.stopgap) {
      // Reached Stopgap but not our own storage: no link to give.
      lines.push(`- ${v.name} — no link; see this case's Files tab`);
    } else {
      lines.push(`- ${v.name} — upload did not finish; ask them to send it`);
    }
  }
  return lines.join("\n");
}
