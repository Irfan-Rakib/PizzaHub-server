import express from "express";
import { getDb } from "../config/db.js";
import { requireAuth } from "../middleware/auth.js";
import { AppError } from "../middleware/errorHandler.js";
import {
  buildUserIdFilter,
  getUserCollection,
  sanitizeUser,
} from "../utils/userLookup.js";

const router = express.Router();

// GET /api/users/me — Authoritative current user profile from MongoDB
router.get("/me", ...requireAuth, async (req, res, next) => {
  try {
    return res.json({
      success: true,
      message: "User profile fetched successfully.",
      data: { user: req.user },
    });
  } catch (err) {
    return next(err);
  }
});

// PATCH /api/users/me — Update permitted profile fields only (never role/premium)
router.patch("/me", ...requireAuth, async (req, res, next) => {
  try {
    const allowedFields = [
      "name",
      "image",
      "phone",
      "address",
      "shopName",
      "shopDescription",
    ];
    const update = {};

    for (const field of allowedFields) {
      if (Object.prototype.hasOwnProperty.call(req.body || {}, field)) {
        if (
          ["shopName", "shopDescription"].includes(field) &&
          req.user.role !== "vendor"
        ) {
          throw new AppError(
            "Only vendor accounts can update shop information.",
            403
          );
        }
        const value = req.body[field];
        if (
          field === "name" &&
          (value === null || typeof value !== "string" || value.trim().length === 0)
        ) {
          throw new AppError("Name must be between 2 and 80 characters.", 400);
        }
        if (value === null || value === "") {
          update[field] = field === "image" ? null : "";
          continue;
        }
        if (typeof value !== "string") {
          throw new AppError(`Invalid value for ${field}.`, 400);
        }
        const trimmed = value.trim();
        if (field === "name") {
          if (trimmed.length < 2 || trimmed.length > 80) {
            throw new AppError("Name must be between 2 and 80 characters.", 400);
          }
          update.name = trimmed;
        } else if (field === "image") {
          if (!/^https?:\/\/.+/i.test(trimmed)) {
            throw new AppError("Image must be a valid HTTP/HTTPS URL.", 400);
          }
          update.image = trimmed;
        } else if (field === "shopName") {
          if (trimmed.length > 200) {
            throw new AppError(
              "Shop name must be 200 characters or fewer.",
              400
            );
          }
          update.shopName = trimmed;
        } else if (field === "shopDescription") {
          if (trimmed.length > 500) {
            throw new AppError(
              "Shop description must be 500 characters or fewer.",
              400
            );
          }
          update.shopDescription = trimmed;
        } else {
          if (trimmed.length > 200) {
            throw new AppError(
              `${field} must be 200 characters or fewer.`,
              400
            );
          }
          update[field] = trimmed;
        }
      }
    }

    if (Object.keys(update).length === 0) {
      throw new AppError("No permitted profile fields provided.", 400);
    }

    update.updatedAt = new Date();

    const db = await getDb();
    const users = await getUserCollection(db);
    await users.updateOne(buildUserIdFilter(req.user.id), { $set: update });
    const updated = await users.findOne(buildUserIdFilter(req.user.id));
    if (!updated) {
      throw new AppError("Authenticated user account not found.", 404);
    }

    return res.json({
      success: true,
      message: "Profile updated successfully.",
      data: { user: sanitizeUser(updated) },
    });
  } catch (err) {
    return next(err);
  }
});

export default router;
