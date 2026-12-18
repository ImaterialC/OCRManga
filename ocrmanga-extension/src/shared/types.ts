export interface DetectorConfig {
  detector: string;
  detection_size: number;
  text_threshold: number;
  det_rotate: boolean;
  det_auto_rotate: boolean;
  det_invert: boolean;
  det_gamma_correct: boolean;
  box_threshold: number;
  unclip_ratio: number;
}

export interface OcrConfig {
  use_mocr_merge: boolean;
  ocr: string;
  min_text_length: number;
  ignore_bubble: number;
  prob: number | null;
}

export interface TranslatorConfig {
  translator: string;
  target_lang: string;
  no_text_lang_skip: boolean;
  skip_lang: string | null;
  gpt_config: string | null;
  translator_chain: string | null;
  selective_translation: string | null;
  enable_post_translation_check: boolean;
  post_check_max_retry_attempts: number;
  post_check_repetition_threshold: number;
  post_check_target_lang_threshold: number;
}

export interface InpainterConfig {
  inpainter: string;
  inpainting_size: number;
  inpainting_precision: string;
}

export interface UpscaleConfig {
  upscaler: string;
  revert_upscaling: boolean;
  upscale_ratio: number | null;
}

export interface ColorizerConfig {
  colorization_size: number;
  denoise_sigma: number;
  colorizer: string;
}

export interface RenderConfig {
  renderer: string;
  alignment: string;
  disable_font_border: boolean;
  font_size_offset: number;
  font_size_minimum: number;
  direction: string;
  uppercase: boolean;
  lowercase: boolean;
  gimp_font: string;
  no_hyphenation: boolean;
  font_color: string | null;
  line_spacing: number | null;
  font_size: number | null;
  rtl: boolean;
}

export interface OCRMangaConfig {
  filter_text: string | null;
  render: RenderConfig;
  upscale: UpscaleConfig;
  translator: TranslatorConfig;
  detector: DetectorConfig;
  colorizer: ColorizerConfig;
  inpainter: InpainterConfig;
  ocr: OcrConfig;
  force_simple_sort: boolean;
  kernel_size: number;
  mask_dilation_offset: number;
}

export interface InstalledModelsInventory {
  detectors: string[];
  ocrs: string[];
  translators: string[];
  inpainters: string[];
  upscalers: string[];
  colorizers: string[];
}

export interface BackendHealth {
  status: "ok" | "degraded";
  auth_required: boolean;
}

export interface WorkerHealthSnapshot {
  available?: boolean;
  degraded?: boolean;
  locked?: boolean;
  restart_count?: number;
  recent_crashes?: number;
  active_job_id?: string | null;
  [key: string]: unknown;
}

export type SugoiProviderId = "sugoi_toolkit" | "yojet" | "local";

export interface SugoiModelInfo {
  name?: string;
  engine?: string;
  version?: string;
  device?: string;
  beam_size?: number | null;
  repetition_penalty?: number | null;
  disable_unk?: boolean | null;
  lang_pair?: string;
  lang_from?: string;
  lang_to?: string;
  use_gpu?: boolean;
  [key: string]: unknown;
}

export interface SugoiServiceStatus {
  provider: SugoiProviderId;
  endpoint: string;
  location: string;
  location_valid: boolean;
  location_error: string | null;
  field_sources: Record<string, string>;
  locked_fields: string[];
  binds_wildcard: boolean;
  firewall_verified: boolean;
  firewall_reason: string;
  firewall_blocking_rules: string[];
  wildcard_start_approved: boolean;
  reachable: boolean;
  ready: boolean;
  verified: boolean;
  ownership_verified: boolean;
  listener_pid?: number | null;
  starting: boolean;
  status_code: number;
  service_generation_id: string | null;
  cache_identity: string | null;
  cache_identity_verified: boolean;
  config_port_mismatch: boolean;
  can_start: boolean;
  ownership: "shared_external" | "local_rollback";
  model_info: SugoiModelInfo;
  error: string | null;
}

export interface SugoiConfigUpdatePayload {
  provider: SugoiProviderId;
  location: string;
  endpoint: string;
  allow_unverified_wildcard_start?: boolean;
  reset_defaults?: boolean;
}

export interface SugoiTestResponse {
  ok: boolean;
  latency_ms: number;
  sample_input: string | null;
  sample_translation: string | null;
  model_fingerprint?: string;
  status: SugoiServiceStatus;
}

export interface SugoiStartResponse {
  ok: boolean;
  already_running: boolean;
  started: boolean;
  starting: boolean;
  model_fingerprint?: string;
  status: SugoiServiceStatus;
}

export interface BackendHealthDetails {
  status: "ok" | "degraded";
  auth_required: boolean;
  queue_size: number;
  active_slots: number;
  max_queue_depth: number;
  queued_bytes: number;
  max_queued_bytes: number;
  retained_results: number;
  retained_bytes: number;
  active_job_id: string | null;
  worker: WorkerHealthSnapshot;
  offline_mode: boolean;
  installed_models: InstalledModelsInventory;
  model_fingerprint: string;
  paired_extension_count: number;
  sugoi?: SugoiServiceStatus;
}

export interface PairResponse {
  paired: boolean;
  origin: string;
  model_fingerprint: string;
}

export type BackendJobStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export interface JobStatusResponse {
  job_id: string;
  idempotency_key: string | null;
  endpoint_kind: string;
  status: BackendJobStatus;
  progress_stage: string | null;
  queue_position: number | null;
  error_code: string | null;
  error_message: string | null;
  result_available: boolean;
  result_size_bytes: number;
  subscriber_count: number;
  cancel_requested: boolean;
  model_fingerprint?: string | null;
}

export interface CancelJobResponse {
  job_id: string;
  action: "noop" | "detached" | "cancelled" | "cancel_requested";
  status: BackendJobStatus;
  remaining_subscribers: number;
  needs_worker_cancel: boolean;
}

export type ErrorCategory =
  | "AUTHENTICATION"
  | "PERMISSION"
  | "INVALID_INPUT"
  | "CONFLICT"
  | "CAPACITY"
  | "INTERRUPTED"
  | "REMOTE_FETCH"
  | "REDIRECT_BLOCKED"
  | "MALFORMED_STREAM"
  | "SERVER_FAILURE"
  | "RESULT_EXPIRED"
  | "RESULT_OVER_CAP"
  | "CANCELLED"
  | "INTERNAL";

export interface StructuredError {
  category: ErrorCategory;
  message: string;
  statusCode?: number;
  retryable: boolean;
  jobId?: string;
}

export interface ExtensionSettings {
  backendUrl: string;
  config: OCRMangaConfig;
  pairedOrigin: string | null;
  pairedAt: number | null;
  lastModelFingerprint: string | null;
}

export interface SubscriberRef {
  requestId: string;
  tabId: number;
  frameId: number;
  pageId: string;
  epoch: number;
  portId: string;
  detached: boolean;
}

export type LedgerJobState =
  | "submitting"
  | "queued"
  | "running"
  | "reconciling"
  | "completed"
  | "failed"
  | "cancelled";

export interface JobLedgerEntry {
  idempotencyKey: string;
  jobId: string | null;
  subscriberId: string | null;
  workerInstanceId: string;
  state: LedgerJobState;
  endpointKind: "image";
  modelFingerprint: string;
  configHash: string;
  sourceUrl?: string;
  subscribers: SubscriberRef[];
  createdAt: number;
  updatedAt: number;
  lastProgress?: string | null;
  queuePosition?: number | null;
  error?: StructuredError;
}

export type PortClientMessage =
  | {
      type: "translate_request";
      requestId: string;
      pageId: string;
      epoch: number;
      sourceUrl?: string;
      imageBase64?: string;
      mimeType?: string;
    }
  | {
      type: "cancel_request";
      requestId: string;
      pageId: string;
      epoch: number;
    }
  | {
      type: "reconcile_page";
      pageId: string;
      epoch: number;
      requestIds: string[];
    };

export type PortServerMessage =
  | {
      type: "job_accepted";
      requestId: string;
      pageId: string;
      epoch: number;
      idempotencyKey: string;
      jobId: string | null;
      cached: boolean;
    }
  | {
      type: "job_status";
      requestId: string;
      pageId: string;
      epoch: number;
      jobId: string | null;
      state: LedgerJobState;
      progressStage?: string | null;
      queuePosition?: number | null;
    }
  | {
      type: "result_start";
      transferId: string;
      requestId: string;
      pageId: string;
      epoch: number;
      jobId: string | null;
      mimeType: "image/png";
      totalBytes: number;
      totalChunks: number;
      fromCache: boolean;
    }
  | {
      type: "result_chunk";
      transferId: string;
      requestId: string;
      pageId: string;
      epoch: number;
      chunkIndex: number;
      chunkBytes: number;
      dataBase64: string;
    }
  | {
      type: "result_end";
      transferId: string;
      requestId: string;
      pageId: string;
      epoch: number;
      totalBytes: number;
      totalChunks: number;
    }
  | {
      type: "job_error";
      requestId: string;
      pageId: string;
      epoch: number;
      jobId: string | null;
      error: StructuredError;
    };

export type TrustedRuntimeRequest =
  | { type: "get_status" }
  | { type: "pair_backend"; backendUrl: string; apiToken: string }
  | { type: "unpair_backend" }
  | { type: "save_config"; config: OCRMangaConfig }
  | { type: "reset_config" }
  | { type: "save_sugoi_config"; payload: SugoiConfigUpdatePayload }
  | { type: "reset_sugoi_config" }
  | { type: "test_sugoi_connection" }
  | { type: "start_sugoi_service" }
  | { type: "reconcile_now" }
  | { type: "get_cache_stats" }
  | { type: "clear_cache" };

export interface TrustedStatusResponse {
  ok: boolean;
  error?: string;
  extensionOrigin: string;
  hasToken: boolean;
  settings: ExtensionSettings;
  health?: BackendHealth;
  healthDetails?: BackendHealthDetails;
  activeLedgerCount: number;
  ledgerEntries: JobLedgerEntry[];
  cacheStats?: { entryCount: number; totalBytes: number; maxBytes: number };
  sugoiTestResult?: SugoiTestResponse;
  sugoiStartResult?: SugoiStartResponse;
}
