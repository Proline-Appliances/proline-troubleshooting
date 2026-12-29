// Types for the Proline support-case API (Stopgap) integration.

export interface SupportImage {
  /** Image bytes as base64, or a data URL ("data:image/jpeg;base64,…"). */
  base64: string;
  fileName?: string;
  contentType?: string;
}

/** Body we POST to the Proline support API. Field names are case-insensitive. */
export interface SupportCaseRequest {
  name: string;
  email: string;
  message: string;
  phone?: string;
  subject?: string;
  model?: string;
  serialNumber?: string;
  orderNumber?: string;
  troubleshootingSummary?: string;
  images?: SupportImage[];
  /**
   * Large files the browser already uploaded to Stopgap's storage (see
   * lib/support/stopgapUpload.ts). Naming them here attaches them to the case.
   */
  uploadedAttachments?: {
    BlobId: string;
    FileName: string;
    ContentType: string;
  }[];
}

/** Success shape (HTTP 200) returned by the Proline support API. */
export interface SupportApiSuccess {
  Success: boolean;
  CaseId: number;
  AttachedImages: number;
}

/** What our own /api/support route returns to the browser. */
export type SupportResult =
  | { ok: true; caseId: number; attachedImages: number; runId?: string }
  // Stopgap refused it and the case was emailed to the team instead. There is
  // no case number to show, but a person has it, so the customer is told the
  // same thing either way.
  | {
      ok: true;
      caseId?: undefined;
      attachedImages: number;
      handedOver: true;
      runId?: string;
    }
  | { ok: false; error: string };
