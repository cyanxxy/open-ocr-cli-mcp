import { providerProfile } from '@open-ocr/engine/providers';
import { CliExitError } from './errors';
import type { ResolvedCliOptions } from './types';

function invalidInput(message: string, hint: string): CliExitError {
  return new CliExitError(message, 2, { code: 'INPUT_INVALID', category: 'input', retryable: false, hint });
}

export function assertProviderMediaTypeSupported(
  mimeType: string,
  options: Pick<ResolvedCliOptions, 'provider' | 'model'>,
): void {
  const profile = providerProfile(options.provider);
  const isPdf = mimeType === 'application/pdf';
  const isImage = mimeType.startsWith('image/');
  if (!isPdf && !isImage) {
    throw invalidInput(`Unsupported document MIME type for ${options.provider}: ${mimeType}`, 'Use a supported image or PDF input.');
  }
  if (isImage && profile.inputImageMimeTypes && !profile.inputImageMimeTypes.includes(mimeType)) {
    const formats = profile.inputImageMimeTypes.map((m) => m.slice('image/'.length).toUpperCase()).join(', ');
    const heicHint = mimeType === 'image/heic' || mimeType === 'image/heif'
      ? ' Use Gemini or Kimi for native HEIC/HEIF input.' : '';
    throw invalidInput(
      `${options.provider}/${options.model} accepts ${formats} image input through this CLI, not ${mimeType}`,
      `Convert this image to one of: ${formats}.${heicHint}`,
    );
  }
  if ((isPdf ? profile.capabilities.pdfs : profile.capabilities.images) === false) {
    const kind = isPdf ? 'PDF' : 'image';
    throw invalidInput(
      `${options.provider}/${options.model} does not support ${kind} input in this CLI profile`,
      `Choose a provider/model that advertises ${kind} support, or convert the document first.`,
    );
  }
}
