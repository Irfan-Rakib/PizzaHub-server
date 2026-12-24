import express from "express";
import multer from "multer";
import { GridFSBucket, ObjectId } from "mongodb";
import { env } from "../config/env.js";
import { getDb } from "../config/db.js";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { AppError } from "../middleware/errorHandler.js";
import { uploadLimiter } from "../middleware/rateLimit.js";

const router = express.Router();

const ALLOWED_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);

function detectImageType(buffer) {
  if (!buffer || buffer.length < 12) return null;
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return "image/png";
  }
  // GIF: GIF87a or GIF89a
  if (
    buffer[0] === 0x47 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x38 &&
    (buffer[4] === 0x37 || buffer[4] === 0x39) &&
    buffer[5] === 0x61
  ) {
    return "image/gif";
  }
  // WEBP: RIFF....WEBP
  if (
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

function makeUploader(maxBytes) {
  return multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxBytes, files: 1 },
    fileFilter: (_req, file, cb) => {
      if (!ALLOWED_MIME_TYPES.has(file.mimetype)) {
        return cb(
          new AppError(
            "Invalid file type. Only JPEG, PNG, WebP, and GIF images are allowed.",
            400
          )
        );
      }
      return cb(null, true);
    },
  });
}

const profileUpload = makeUploader(2 * 1024 * 1024); // 2 MB
const productUpload = makeUploader(5 * 1024 * 1024); // 5 MB

function getPublicServerOrigin(req) {
  if (env.publicApiUrl) return env.publicApiUrl;
  const host = req.get("x-forwarded-host") || req.get("host");
  const proto = req.get("x-forwarded-proto") || req.protocol || "http";
  if (host) return `${proto}://${host}`;
  return `http://localhost:${env.port}`;
}

async function tryUploadToImgBB(file, prefix) {
  if (!env.imgbbApiKey) return null;

  const base64Image = file.buffer.toString("base64");
  const formData = new URLSearchParams();
  formData.append("image", base64Image);
  formData.append("name", `${prefix}-${Date.now()}`);

  const response = await fetch(
    `https://api.imgbb.com/1/upload?key=${encodeURIComponent(env.imgbbApiKey)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formData.toString(),
    }
  );

  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload?.success || !payload?.data?.url) {
    const reason =
      payload?.error?.message || `ImgBB HTTP ${response.status}`;
    throw new Error(reason);
  }

  return {
    provider: "imgbb",
    url: payload.data.url,
    displayUrl: payload.data.display_url || payload.data.url,
    deleteUrl: payload.data.delete_url || null,
  };
}

async function uploadToGridFS(req, file, detectedMime, prefix) {
  const db = await getDb();
  const bucket = new GridFSBucket(db, { bucketName: "uploads" });
  const ext = detectedMime.split("/")[1] || "bin";
  const filename = `${prefix}-${Date.now()}.${ext}`;

  const fileId = await new Promise((resolve, reject) => {
    const stream = bucket.openUploadStream(filename, {
      metadata: {
        contentType: detectedMime,
        prefix,
        size: file.size,
        uploadedAt: new Date(),
      },
    });
    stream.on("error", reject);
    stream.on("finish", () => resolve(stream.id));
    stream.end(file.buffer);
  });

  const url = `${getPublicServerOrigin(req)}/api/uploads/files/${fileId}`;
  return {
    provider: "gridfs",
    url,
    displayUrl: url,
    deleteUrl: null,
  };
}

async function handleImageUpload(req, file, prefix) {
  if (!file || !file.buffer) {
    throw new AppError("Please select an image file to upload.", 400);
  }

  const detectedMime = detectImageType(file.buffer);
  if (!detectedMime || !ALLOWED_MIME_TYPES.has(detectedMime)) {
    throw new AppError(
      "File contents do not match a valid image format (JPEG, PNG, WebP, or GIF).",
      400
    );
  }

  // Primary: ImgBB when IMGBB_API_KEY is configured.
  if (env.imgbbApiKey) {
    try {
      const result = await tryUploadToImgBB(file, prefix);
      if (result) {
        return { ...result, mime: detectedMime, size: file.size };
      }
    } catch (err) {
      // Fallback cleanly to MongoDB GridFS if ImgBB blocks the key/IP (e.g. code 103).
      console.warn(
        `[Uploads] ImgBB unavailable (${err.message}). Storing in MongoDB GridFS.`
      );
    }
  }

  const fallback = await uploadToGridFS(req, file, detectedMime, prefix);
  return { ...fallback, mime: detectedMime, size: file.size };
}

// GET /api/uploads/files/:id — Serves images stored in MongoDB GridFS fallback
router.get("/files/:id", async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      throw new AppError("Invalid file ID.", 400);
    }

    const db = await getDb();
    const objectId = new ObjectId(id);
    const meta = await db.collection("uploads.files").findOne({ _id: objectId });

    if (!meta) {
      throw new AppError("Image not found.", 404);
    }

    res.setHeader(
      "Content-Type",
      meta.contentType || meta.metadata?.contentType || "application/octet-stream"
    );
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");

    const bucket = new GridFSBucket(db, { bucketName: "uploads" });
    const stream = bucket.openDownloadStream(objectId);
    stream.on("error", next);
    stream.pipe(res);
  } catch (err) {
    return next(err);
  }
});

// POST /api/uploads/profile-image — Public (for signup avatar), strictly validated & rate-limited
router.post(
  "/profile-image",
  uploadLimiter,
  profileUpload.single("image"),
  async (req, res, next) => {
    try {
      const uploaded = await handleImageUpload(req, req.file, "profile");
      return res.status(201).json({
        success: true,
        message: "Profile image uploaded successfully.",
        data: uploaded,
      });
    } catch (err) {
      return next(err);
    }
  }
);

// POST /api/uploads/product-image — Authenticated vendor/admin product image upload
router.post(
  "/product-image",
  uploadLimiter,
  ...requireAuth,
  requireRole("vendor", "admin"),
  productUpload.single("image"),
  async (req, res, next) => {
    try {
      const uploaded = await handleImageUpload(req, req.file, "product");
      return res.status(201).json({
        success: true,
        message: "Product image uploaded successfully.",
        data: uploaded,
      });
    } catch (err) {
      return next(err);
    }
  }
);

export default router;
