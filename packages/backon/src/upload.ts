import { AppError } from "./error";
import type { BackonContext } from "./types";
import {
  DEFAULT_MAX_BODY_BYTES,
  baseMimeType,
  declaredTypeMatchesBytes,
  isEmptyPlaceholder,
  missingFileFields,
} from "./upload-core";

export interface UploadOptions {
  /** Rejects any file over this size with a 400. Unset means no per-file limit; `maxBodyBytes` still caps the whole request. */
  maxFileSizeBytes?: number;
  /** Rejects any file whose type isn't in this list with a 400. Unset means no restriction. */
  allowedMimeTypes?: string[];
  /**
   * Cap on the whole request body, checked before anything is parsed: a
   * request over it gets a 413 without being read into memory. Defaults to
   * 10mb. A file can't be bigger than the request carrying it, so raise this
   * alongside `maxFileSizeBytes` for large uploads.
   */
  maxBodyBytes?: number;
  /** File fields that must arrive with at least one file. A request missing any gets a 400 `missing_file`. */
  requiredFields?: string[];
}

export type UploadHandler = (
  c: BackonContext,
  data: { files: Record<string, File[]> }
) => Response | Promise<Response>;

function payloadTooLarge(maxBytes: number): AppError {
  return new AppError(413, "payload_too_large", `Upload is over the ${maxBytes} byte limit`);
}

/**
 * Reads the request body, but never more than `maxBytes` of it. A declared
 * Content-Length over the cap is rejected without reading anything; a body
 * with no (or a wrong) Content-Length is counted as it streams in and cut off
 * the moment it passes the cap.
 */
async function readBodyCapped(request: Request, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) throw payloadTooLarge(maxBytes);
  if (!request.body) return new Uint8Array();

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw payloadTooLarge(maxBytes);
    }
    chunks.push(value);
  }

  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/**
 * The one corner of FormData this file uses. Declared here instead of using
 * FormData itself because the DOM and Bun typings disagree on its iterator
 * types, while forEach lines up in both.
 */
interface ParsedForm {
  forEach(callback: (value: unknown, key: string) => void): void;
}

async function parseMultipart(c: BackonContext, body: Uint8Array): Promise<ParsedForm> {
  const contentType = c.req.header("content-type");
  if (!contentType) throw new AppError(400, "invalid_multipart", "Expected a multipart/form-data request");
  try {
    return await new Response(body, { headers: { "content-type": contentType } }).formData();
  } catch {
    throw new AppError(400, "invalid_multipart", "Could not read the multipart/form-data body");
  }
}

/**
 * Parses a multipart/form-data request, validating each file against
 * `maxFileSizeBytes`/`allowedMimeTypes` before the handler runs, the same
 * "validate first, throw AppError(400, ...) on failure" contract as
 * defineRoute(), just for files instead of a JSON body. The whole request is
 * capped at `maxBodyBytes` before parsing starts. Fields uploaded more than
 * once under the same name all land under that field's array, same as a
 * single file, so a field's value is always an array when present.
 *
 * Declared image types (png, jpeg, gif, webp) are checked against the file's
 * actual first bytes, so a client can't label other content as an image.
 *
 *   app.post("/avatar", defineUpload(
 *     {
 *       maxFileSizeBytes: 2 * 1024 * 1024,
 *       allowedMimeTypes: ["image/png", "image/jpeg"],
 *       requiredFields: ["avatar"],
 *     },
 *     async (c, { files }) => c.json({ uploaded: files.avatar?.length })
 *   ));
 */
export function defineUpload(options: UploadOptions, handler: UploadHandler) {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  return async (c: BackonContext): Promise<Response> => {
    const body = await readBodyCapped(c.req.raw, maxBodyBytes);
    const form = await parseMultipart(c, body);
    const files: Record<string, File[]> = {};

    const entries: [string, unknown][] = [];
    form.forEach((value, field) => entries.push([field, value]));

    for (const [field, file] of entries) {
      // Text fields come through as strings; only File entries are uploads.
      if (!(file instanceof File)) continue;
      if (isEmptyPlaceholder(file.name, file.size)) continue;

      if (options.maxFileSizeBytes !== undefined && file.size > options.maxFileSizeBytes) {
        throw new AppError(
          400,
          "file_too_large",
          `${file.name} is ${file.size} bytes, over the ${options.maxFileSizeBytes} byte limit`
        );
      }
      if (options.allowedMimeTypes && !options.allowedMimeTypes.includes(baseMimeType(file.type))) {
        throw new AppError(400, "unsupported_file_type", `${file.name} has unsupported type "${file.type}"`);
      }
      const leadingBytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());
      if (!declaredTypeMatchesBytes(file.type, leadingBytes)) {
        throw new AppError(400, "unsupported_file_type", `${file.name} is not really ${baseMimeType(file.type)}`);
      }

      (files[field] ??= []).push(file);
    }

    const missing = missingFileFields(options.requiredFields, files);
    if (missing.length > 0) {
      throw new AppError(400, "missing_file", `Missing file field${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}`, {
        fields: missing,
      });
    }

    return handler(c, { files });
  };
}
