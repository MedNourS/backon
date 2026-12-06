import type { Request, Response, NextFunction } from "express";
import multer, { type Multer } from "multer";
import { AppError } from "../error";
import {
  DEFAULT_MAX_BODY_BYTES,
  baseMimeType,
  declaredTypeMatchesBytes,
  isEmptyPlaceholder,
  missingFileFields,
} from "../upload-core";
import { createContext, type BackonContext } from "./types";

export interface UploadOptions {
  /** Rejects any file over this size with a 400. Unset means each file is capped by `maxBodyBytes` instead. */
  maxFileSizeBytes?: number;
  /** Rejects any file whose type isn't in this list with a 400. Unset means no restriction. */
  allowedMimeTypes?: string[];
  /**
   * Cap on the whole request body. A declared Content-Length over it gets a
   * 413 before anything is read; a body with no Content-Length is cut off at
   * this size per file as it streams in. Defaults to 10mb. A file can't be
   * bigger than the request carrying it, so raise this alongside
   * `maxFileSizeBytes` for large uploads.
   */
  maxBodyBytes?: number;
  /** File fields that must arrive with at least one file. A request missing any gets a 400 `missing_file`. */
  requiredFields?: string[];
}

export type UploadHandler = (
  c: BackonContext,
  data: { files: Record<string, Express.Multer.File[]> }
) => unknown | Promise<unknown>;

/**
 * Same contract as the Hono defineUpload: parses a multipart/form-data
 * request, validates each file against maxFileSizeBytes/allowedMimeTypes,
 * throws AppError(400, ...) on the first violation, and checks declared image
 * types (png, jpeg, gif, webp) against the file's actual first bytes. Built
 * on multer (kept in memory, not written to disk, same "handler decides what
 * happens to the data" philosophy as everything else here) since Express has
 * no built-in multipart parser the way Hono's c.req.parseBody() is.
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
  const upload: Multer = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: options.maxFileSizeBytes ?? maxBodyBytes },
  });
  const parseMultipart = upload.any();

  return (req: Request, res: Response, next: NextFunction): void => {
    const declaredLength = Number(req.header("content-length") ?? 0);
    if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
      next(new AppError(413, "payload_too_large", `Upload is over the ${maxBodyBytes} byte limit`));
      return;
    }

    parseMultipart(req, res, async (err: unknown) => {
      if (err) {
        const code = (err as { code?: string }).code === "LIMIT_FILE_SIZE" ? "file_too_large" : "invalid_upload";
        next(new AppError(400, code, err instanceof Error ? err.message : "Upload failed"));
        return;
      }

      try {
        const filesByField: Record<string, Express.Multer.File[]> = {};
        for (const file of (req.files as Express.Multer.File[]) ?? []) {
          if (isEmptyPlaceholder(file.originalname, file.size)) continue;
          if (options.allowedMimeTypes && !options.allowedMimeTypes.includes(baseMimeType(file.mimetype))) {
            throw new AppError(400, "unsupported_file_type", `${file.originalname} has unsupported type "${file.mimetype}"`);
          }
          if (!declaredTypeMatchesBytes(file.mimetype, file.buffer.subarray(0, 12))) {
            throw new AppError(400, "unsupported_file_type", `${file.originalname} is not really ${baseMimeType(file.mimetype)}`);
          }
          (filesByField[file.fieldname] ??= []).push(file);
        }

        const missing = missingFileFields(options.requiredFields, filesByField);
        if (missing.length > 0) {
          throw new AppError(400, "missing_file", `Missing file field${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}`, {
            fields: missing,
          });
        }

        const ctx = createContext(req, res);
        await handler(ctx, { files: filesByField });
      } catch (handlerErr) {
        next(handlerErr);
      }
    });
  };
}
