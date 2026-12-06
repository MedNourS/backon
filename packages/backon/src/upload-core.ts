/** Framework-agnostic upload helpers, shared by the Hono and Express defineUpload(). */

/** Default cap on a whole upload request, enforced before anything is parsed. */
export const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024; // 10mb

/** Content-Type headers can carry parameters ("text/plain;charset=utf-8"), but comparisons only care about the type itself. */
export function baseMimeType(type: string): string {
  return type.split(";")[0]?.trim() ?? type;
}

type SniffableImageType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

const SNIFFABLE_TYPES = new Set<string>(["image/png", "image/jpeg", "image/gif", "image/webp"]);

function hasBytesAt(bytes: Uint8Array, signature: number[], offset = 0): boolean {
  return signature.every((byte, i) => bytes[offset + i] === byte);
}

/** The image type a file's leading bytes say it is, or undefined if they match none of the formats below. */
export function sniffImageType(bytes: Uint8Array): SniffableImageType | undefined {
  if (hasBytesAt(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (hasBytesAt(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (hasBytesAt(bytes, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || hasBytesAt(bytes, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) {
    return "image/gif";
  }
  // WebP is a RIFF container: "RIFF", a 4-byte size, then "WEBP".
  if (hasBytesAt(bytes, [0x52, 0x49, 0x46, 0x46]) && hasBytesAt(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  return undefined;
}

/**
 * A client says what a file is; its first bytes say what it actually is. For
 * the image types recognized above the two have to agree, otherwise an HTML
 * page could be uploaded as "image/png" and later served back from the same
 * origin. Types with no signature here (text, pdf, svg, ...) pass on the
 * declared type alone.
 */
export function declaredTypeMatchesBytes(declaredType: string, leadingBytes: Uint8Array): boolean {
  const declared = baseMimeType(declaredType);
  if (!SNIFFABLE_TYPES.has(declared)) return true;
  return sniffImageType(leadingBytes) === declared;
}

/** The fields in `required` that arrived with no file. */
export function missingFileFields(required: string[] | undefined, files: Record<string, unknown[]>): string[] {
  return (required ?? []).filter((field) => !files[field]?.length);
}

/**
 * A browser submits an empty, nameless file part for a file input nobody
 * picked a file in. That means "no file", not a 0-byte upload. Bun's
 * multipart parser reports that missing filename as `undefined` rather than
 * "", so test for any falsy name.
 */
export function isEmptyPlaceholder(name: string | undefined, size: number): boolean {
  return !name && size === 0;
}
