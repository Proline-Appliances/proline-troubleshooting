import { NextResponse } from "next/server";
import { corsPreflight, withCors } from "@/lib/cors";
import {
  MAX_VIDEO_BYTES,
  VIDEO_TYPES,
  type StopgapUploadTicket,
} from "@/lib/support/stopgapUpload";

/**
 * Asks Stopgap for a one-off address the browser can upload a video to.
 *
 * This exists so the video ends up under the case's Files tab in Stopgap and
 * not only as a link in the case text. The call needs the API key, so it has to
 * be made here; the bytes themselves go from the browser straight to Stopgap's
 * storage and never touch this function.
 *
 * The address is good for 60 minutes, and a file that is uploaded but never
 * attached to a case is deleted on Stopgap's side after about a week.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SUBMIT_URL =
  process.env.PROLINE_SUPPORT_API_URL ||
  "https://stopgap.azurewebsites.net/api/PublicSupport/SubmitCase";
const UPLOAD_URL =
  process.env.PROLINE_SUPPORT_UPLOAD_API_URL ||
  SUBMIT_URL.replace(/\/SubmitCase\/?$/i, "/CreateUploadUrl");

// Each call reserves storage on someone else's account. Best-effort,
// per-instance, same as the case route.
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 12;
const hits = new Map<string, { count: number; resetAt: number }>();
function rateLimited(ip: string): boolean {
  const now = Date.now();
  const entry = hits.get(ip);
  if (!entry || now > entry.resetAt) {
    hits.set(ip, { count: 1, resetAt: now + WINDOW_MS });
    return false;
  }
  entry.count += 1;
  return entry.count > MAX_PER_WINDOW;
}

/** Field names from Stopgap are PascalCase; don't depend on it. */
function pick(obj: Record<string, unknown>, name: string): unknown {
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(obj)) {
    if (k.toLowerCase() === want) return v;
  }
  return undefined;
}

/** RequiredHeaders as a plain name → value map, whichever shape it arrives in. */
function headerMap(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (Array.isArray(raw)) {
    for (const h of raw) {
      if (!h || typeof h !== "object") continue;
      const o = h as Record<string, unknown>;
      const name = pick(o, "name") ?? pick(o, "key");
      const value = pick(o, "value");
      if (typeof name === "string" && typeof value === "string")
        out[name] = value;
    }
  } else if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "string") out[k] = v;
    }
  }
  return out;
}

export function OPTIONS(request: Request) {
  return corsPreflight(request);
}

export async function POST(request: Request) {
  const fail = (error: string, status: number) =>
    withCors(NextResponse.json({ error }, { status }), request);

  const ip =
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  if (rateLimited(ip)) return fail("rate_limited", 429);

  const key = process.env.PROLINE_SUPPORT_API_KEY;
  if (!key) return fail("not_configured", 503);

  let input: Record<string, unknown>;
  try {
    input = (await request.json()) as Record<string, unknown>;
  } catch {
    return fail("bad_request", 400);
  }
  const fileName =
    typeof input.fileName === "string" ? input.fileName.trim().slice(-120) : "";
  const contentType =
    typeof input.contentType === "string" ? input.contentType : "";
  const sizeBytes = Number(input.sizeBytes);
  if (
    !fileName ||
    !VIDEO_TYPES.includes(contentType) ||
    !Number.isFinite(sizeBytes) ||
    sizeBytes <= 0 ||
    sizeBytes > MAX_VIDEO_BYTES
  ) {
    return fail("bad_request", 400);
  }

  // The time is logged with every failure because Stopgap's developer asked
  // for exactly that: the response and when we tried.
  const at = new Date().toISOString();
  let res: Response;
  try {
    res = await fetch(UPLOAD_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Api-Key": key },
      body: JSON.stringify({
        FileName: fileName,
        ContentType: contentType,
        SizeBytes: sizeBytes,
      }),
      cache: "no-store",
    });
  } catch (e) {
    console.error(
      `[stopgap-upload] couldn't reach CreateUploadUrl at ${at}:`,
      e instanceof Error ? e.message : e,
    );
    return fail("upstream_unreachable", 502);
  }

  if (res.status !== 200) {
    const detail = (await res.text().catch(() => "")).slice(0, 500);
    console.error(
      `[stopgap-upload] CreateUploadUrl answered ${res.status} at ${at}: ${detail || "(empty body)"}`,
    );
    return fail("upstream_refused", 502);
  }

  const data = (await res.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;
  const blobId = data ? pick(data, "BlobId") : undefined;
  const storedName = data ? pick(data, "FileName") : undefined;
  const uploadUrl = data ? pick(data, "UploadUrl") : undefined;
  if (
    (typeof blobId !== "string" && typeof blobId !== "number") ||
    typeof storedName !== "string" ||
    typeof uploadUrl !== "string" ||
    !uploadUrl.startsWith("https://")
  ) {
    console.error(
      `[stopgap-upload] CreateUploadUrl answered 200 at ${at} without the expected fields: ${Object.keys(data ?? {}).join(", ") || "(not JSON)"}`,
    );
    return fail("upstream_unexpected", 502);
  }

  const ticket: StopgapUploadTicket = {
    blobId: String(blobId),
    fileName: storedName,
    contentType,
    uploadUrl,
    requiredHeaders: headerMap(data ? pick(data, "RequiredHeaders") : undefined),
  };
  return withCors(NextResponse.json(ticket), request);
}
