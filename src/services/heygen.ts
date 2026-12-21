import { config } from "../config.js";

const BASE = config.heygen.baseUrl;
const V3 = "/v3/video-translations";

const headers = {
  "x-api-key": config.heygen.apiKey,
  "Content-Type": "application/json",
  Accept: "application/json",
};

// ── Generic request helper ──────────────────────────────────

/** Fehlerantwort der HeyGen-API; `status` erlaubt z. B. die Behandlung von 404. */
export class HeyGenApiError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = "HeyGenApiError";
  }
}

const MAX_RATE_LIMIT_RETRIES = 3;

async function request<T>(
  method: string,
  path: string,
  body?: unknown
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });

    if (res.ok) return res.json() as Promise<T>;

    const text = await res.text();

    // Lesende Aufrufe bei Rate-Limit wiederholen; schreibende übernehmen die Jobs
    if (res.status === 429 && method === "GET" && attempt < MAX_RATE_LIMIT_RETRIES) {
      const retryAfter = Number(res.headers.get("retry-after")) || 2 ** attempt;
      await new Promise((r) => setTimeout(r, Math.min(retryAfter, 30) * 1000));
      continue;
    }

    throw new HeyGenApiError(
      res.status,
      `HeyGen API ${method} ${path} → ${res.status}: ${text}`
    );
  }
}

// ── Types ───────────────────────────────────────────────────

// v3 wraps successful responses in { data }; errors come as HTTP status codes.
interface HeyGenResponse<T> {
  data: T;
  error?: string | null;
}

type FileSource =
  | { type: "url"; url: string }
  | { type: "asset_id"; asset_id: string };

export type TranslationMode = "speed" | "precision";

/** Map legacy project settings ("fast"/"quality") to v3 API modes. */
export function toApiMode(mode?: string): TranslationMode {
  return mode === "quality" || mode === "precision" ? "precision" : "speed";
}

interface CreateTranslationResult {
  video_translation_ids: string[];
}

interface ProofreadCreateResult {
  proofread_ids: string[];
  status: string;
}

export interface ProofreadSession {
  id: string;
  title: string | null;
  status: "processing" | "completed" | "failed";
  output_language: string | null;
  input_language: string | null;
  submitted_for_review: boolean | null;
  created_at: number | null;
  failure_message: string | null;
}

interface SrtDownload {
  srt_url: string;
  original_srt_url: string | null;
}

interface GenerateFromProofreadResult {
  video_translation_id: string;
  status: string;
}

export interface VideoTranslationDetail {
  id: string;
  title: string | null;
  status: "pending" | "running" | "completed" | "failed";
  output_language: string | null;
  input_language: string | null;
  duration: number | null;
  translate_audio_only: boolean | null;
  /** Only present when status is completed. Presigned, expires — download promptly. */
  video_url: string | null;
  audio_url: string | null;
  srt_caption_url: string | null;
  vtt_caption_url: string | null;
  callback_id: string | null;
  created_at: number | null;
  failure_message: string | null;
}

export interface HeyGenFolder {
  folder_id: string;
  name: string;
  /** Fehlt bei Ordnern auf der obersten Ebene. */
  parent_id?: string | null;
  type: "mixed" | "video" | "video_translate" | "asset";
  is_trash: boolean;
  created_at: number;
  updated_at: number;
  creator_username?: string | null;
}

// ── Folders ─────────────────────────────────────────────────
// v3 kann Ordner nur anlegen und einzeln abrufen, nicht auflisten.
// Den Ordnerbaum baut services/folders.ts daraus zusammen.

export async function createFolder(params: {
  name: string;
  parent_id?: string;
  type?: "mixed" | "video" | "video_translate";
}): Promise<HeyGenFolder> {
  const res = await request<HeyGenResponse<HeyGenFolder>>("POST", "/v3/folders", params);
  return res.data;
}

export async function getFolder(folderId: string): Promise<HeyGenFolder> {
  const res = await request<HeyGenResponse<HeyGenFolder>>(
    "GET",
    `/v3/folders/${encodeURIComponent(folderId)}`
  );
  return res.data;
}

// ── Languages ───────────────────────────────────────────────

/** Zielsprachen, die der aktuelle Tarif nutzen kann (sonst alle unterstützten). */
export async function listSupportedLanguages(): Promise<string[]> {
  const res = await request<
    HeyGenResponse<{ languages: string[]; available_on_current_plan?: string[] | null }>
  >("GET", `${V3}/languages`);
  const { languages, available_on_current_plan: available } = res.data;
  return available?.length ? available : languages;
}

// ── Translate (direct, without proofread) ───────────────────

export async function createVideoTranslation(params: {
  video_url: string;
  title: string;
  output_languages: string[];
  mode?: TranslationMode;
  speaker_num?: number;
  translate_audio_only?: boolean;
  enable_dynamic_duration?: boolean;
  disable_music_track?: boolean;
  enable_speech_enhancement?: boolean;
  enable_caption?: boolean;
  brand_voice_id?: string;
  callback_url?: string;
  callback_id?: string;
}) {
  const { video_url, ...rest } = params;
  const video: FileSource = { type: "url", url: video_url };
  return request<HeyGenResponse<CreateTranslationResult>>("POST", V3, {
    video,
    ...rest,
  });
}

// ── Proofread Sessions ──────────────────────────────────────

export async function createProofreadSession(params: {
  video_url: string;
  title: string;
  output_languages: string[];
  mode?: TranslationMode;
  speaker_num?: number;
  folder_id?: string;
  enable_video_stretching?: boolean;
  disable_music_track?: boolean;
  enable_speech_enhancement?: boolean;
  keep_the_same_format?: boolean;
  brand_glossary_id?: string;
}) {
  const { video_url, ...rest } = params;
  const video: FileSource = { type: "url", url: video_url };
  return request<HeyGenResponse<ProofreadCreateResult>>(
    "POST",
    `${V3}/proofreads`,
    { video, ...rest }
  );
}

export async function getProofreadSession(proofreadId: string) {
  return request<HeyGenResponse<ProofreadSession>>(
    "GET",
    `${V3}/proofreads/${proofreadId}`
  );
}

export async function downloadProofreadSrt(proofreadId: string) {
  return request<HeyGenResponse<SrtDownload>>(
    "GET",
    `${V3}/proofreads/${proofreadId}/srt`
  );
}

/**
 * Datei als HeyGen-Asset hochladen (max. 32 MB).
 * Erlaubt u. a. srt — dadurch braucht der SRT-Rückweg keine von außen
 * erreichbare URL, was lokalen Storage und die Desktop-App erst möglich macht.
 */
export async function uploadAsset(
  filename: string,
  content: string | Buffer,
  contentType: string
) {
  const form = new FormData();
  form.append("file", new Blob([content], { type: contentType }), filename);

  // Kein Content-Type setzen — fetch ergänzt die multipart-boundary selbst
  const res = await fetch(`${BASE}/v3/assets`, {
    method: "POST",
    headers: { "x-api-key": config.heygen.apiKey, Accept: "application/json" },
    body: form,
  });

  if (!res.ok) {
    throw new Error(`HeyGen API POST /v3/assets → ${res.status}: ${await res.text()}`);
  }

  return res.json() as Promise<
    HeyGenResponse<{ asset_id: string; url: string; mime_type: string; size_bytes: number }>
  >;
}

/** Bearbeitete SRT über eine Asset-ID zurückspielen. */
export async function uploadProofreadSrt(proofreadId: string, assetId: string) {
  const srt: FileSource = { type: "asset_id", asset_id: assetId };
  return request<HeyGenResponse<ProofreadSession>>(
    "PUT",
    `${V3}/proofreads/${proofreadId}/srt`,
    { srt }
  );
}

export async function generateVideoFromProofread(
  proofreadId: string,
  params: {
    translate_audio_only?: boolean;
    callback_url?: string;
    callback_id?: string;
  } = {}
) {
  return request<HeyGenResponse<GenerateFromProofreadResult>>(
    "POST",
    `${V3}/proofreads/${proofreadId}/generate`,
    params
  );
}

// ── Videos (v3, inkl. übersetzter Videos) ───────────────────

export interface VideoListItem {
  id: string;
  title: string | null;
  status: "pending" | "processing" | "completed" | "failed";
  created_at: number | null;
  completed_at: number | null;
  video_url: string | null;
  video_page_url: string | null;
  subtitle_url: string | null;
  duration: number | null;
  folder_id: string | null;
  /** Gesetzt = übersetztes Video, sonst generiertes Video */
  output_language: string | null;
}

interface VideoListPage {
  data: VideoListItem[];
  has_more: boolean;
  next_token?: string | null;
  error?: string | null;
}

export async function listVideos(params: {
  folder_id?: string;
  title?: string;
  limit?: number;
  token?: string;
} = {}) {
  const qs = new URLSearchParams();
  if (params.folder_id) qs.set("folder_id", params.folder_id);
  if (params.title) qs.set("title", params.title);
  qs.set("limit", String(params.limit ?? 100));
  if (params.token) qs.set("token", params.token);
  return request<VideoListPage>("GET", `/v3/videos?${qs}`);
}

/** Einzelnes Video (inkl. frischer video_url/subtitle_url). */
export async function getVideo(videoId: string): Promise<VideoListItem> {
  const res = await request<Record<string, unknown>>("GET", `/v3/videos/${videoId}`);
  const detail = res && typeof res === "object" && "data" in res ? res.data : res;
  return detail as VideoListItem;
}

/** Alle Videos eines Ordners laden (paginiert, gedeckelt auf maxItems). */
export async function listAllFolderVideos(folderId: string, maxItems = 300) {
  const videos: VideoListItem[] = [];
  let token: string | undefined;

  do {
    const page = await listVideos({ folder_id: folderId, limit: 100, token });
    videos.push(...(page.data ?? []));
    token = page.has_more && page.next_token ? page.next_token : undefined;
  } while (token && videos.length < maxItems);

  return videos.slice(0, maxItems);
}

// ── Video Translations ──────────────────────────────────────

export async function getVideoTranslation(videoTranslationId: string) {
  return request<HeyGenResponse<VideoTranslationDetail>>(
    "GET",
    `${V3}/${videoTranslationId}`
  );
}

export async function listVideoTranslations(limit = 20, token?: string) {
  const qs = new URLSearchParams({ limit: String(limit) });
  if (token) qs.set("token", token);
  return request<{
    data: VideoTranslationDetail[];
    has_more: boolean;
    next_token?: string | null;
    error?: string | null;
  }>("GET", `${V3}?${qs}`);
}

export async function deleteVideoTranslation(videoTranslationId: string) {
  return request<HeyGenResponse<unknown>>(
    "DELETE",
    `${V3}/${videoTranslationId}`
  );
}
