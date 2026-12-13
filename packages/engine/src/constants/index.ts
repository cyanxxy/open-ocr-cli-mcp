/** Engine-wide file and document limits. */

export const FILE_CONSTRAINTS = {
  /** Absolute max for any single image (70 MB raw leaves headroom under 100 MB inline payload ceiling). */
  MAX_IMAGE_SIZE: 70 * 1024 * 1024,
  MAX_IMAGE_SIZE_LABEL: '70MB',
  /** PDF document limit per Gemini document-processing guidance. */
  MAX_PDF_SIZE: 50 * 1024 * 1024,
  MAX_PDF_SIZE_LABEL: '50MB',
  MAX_PDF_PAGES: 1000,
  /** Max pages rendered to images in one request when `--pages` page selection is used. */
  MAX_SELECTED_PDF_PAGES: 50,
  /** Max decoded bytes for an inline base64 input (keeps JSON-RPC / request envelopes bounded). */
  MAX_BASE64_INPUT_BYTES: 5 * 1024 * 1024,
  MAX_BASE64_INPUT_LABEL: '5MB',
  /** Max string length for an inline base64 / data-URI payload (~5 MB decoded plus data: header). */
  MAX_BASE64_DATA_CHARS: 7_000_000,
  SUPPORTED_IMAGE_MIME_TYPES: [
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
    'image/heic',
    'image/heif',
  ],
  SUPPORTED_DOCUMENT_MIME_TYPES: ['application/pdf'],
} as const;

/** File-extension to MIME map shared by every host. */
export const EXTENSION_TO_MIME: Readonly<Record<string, string>> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
};

/** Max input size for a given MIME type (PDF vs image). */
export function maxFileSizeForMime(mimeType: string): { bytes: number; label: string } {
  return mimeType === 'application/pdf'
    ? { bytes: FILE_CONSTRAINTS.MAX_PDF_SIZE, label: FILE_CONSTRAINTS.MAX_PDF_SIZE_LABEL }
    : { bytes: FILE_CONSTRAINTS.MAX_IMAGE_SIZE, label: FILE_CONSTRAINTS.MAX_IMAGE_SIZE_LABEL };
}
