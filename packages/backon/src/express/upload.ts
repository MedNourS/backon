import { Readable } from "node:stream";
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
   * 413 before anything is read; a body with no Content-Length is counted
   * before multipart parsing. Defaults to 10mb.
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

    void readBodyCapped(req, maxBodyBytes)
      .then((body) => {
        const replay = Object.assign(Readable.from([body]), {
          headers: req.headers,
          method: req.method,
          url: req.url,
          originalUrl: req.originalUrl,
        }) as Request;
        parseMultipart(replay, res, async (err: unknown) => {
          if (err) {
            const code = (err as { code?: string }).code === "LIMIT_FILE_SIZE" ? "file_too_large" : "invalid_upload";
            next(new AppError(400, code, err instanceof Error ? err.message : "Upload failed"));
            return;
          }

          req.body = replay.body;
          req.files = replay.files;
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
      })
      .catch(next);
  };
}

function readBodyCapped(req: Request, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let overLimit = false;

    const onData = (chunk: Buffer | string) => {
      if (overLimit) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.byteLength;
      if (total > maxBytes) {
        overLimit = true;
        chunks.length = 0;
        req.off("data", onData);
        req.resume();
        reject(new AppError(413, "payload_too_large", `Upload is over the ${maxBytes} byte limit`));
        return;
      }
      chunks.push(buffer);
    };
    req.on("data", onData);
    req.once("end", () => {
      if (!overLimit) resolve(Buffer.concat(chunks, total));
    });
    req.once("error", reject);
    req.once("aborted", () => reject(new AppError(400, "invalid_upload", "Upload request was aborted")));
  });
}
