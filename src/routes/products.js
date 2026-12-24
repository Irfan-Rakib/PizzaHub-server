import express from "express";
import { ObjectId } from "mongodb";
import { getDb } from "../config/db.js";
import {
  optionalAuth,
  requireAuth,
  requirePremiumVendor,
  requireRole,
} from "../middleware/auth.js";
import { AppError } from "../middleware/errorHandler.js";
import { findUsersByIds } from "../utils/userLookup.js";

const router = express.Router();

export const PRODUCT_CATEGORIES = [
  "Classic",
  "Chicken",
  "Beef",
  "Seafood",
  "Vegetarian",
  "Cheese & Specialty",
  "Sides",
  "Drinks",
];

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function serializeProduct(doc, vendorMap = null) {
  const vendor =
    vendorMap?.get(String(doc.vendorId)) ||
    doc.vendorSnapshot || {
      id: String(doc.vendorId),
      name: "Local Pizza Shop",
      shopName: "",
      image: null,
    };

  return {
    id: String(doc._id),
    name: doc.name,
    description: doc.description,
    price: Number(doc.price),
    category: doc.category,
    image: doc.image,
    vendorId: String(doc.vendorId),
    vendor: {
      id: vendor.id || String(doc.vendorId),
      name: vendor.shopName || vendor.name || "Local Pizza Shop",
      ownerName: vendor.name || "",
      image: vendor.image || null,
    },
    status: doc.status,
    rejectionReason: doc.rejectionReason || null,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

function validateProductInput(body, { partial = false } = {}) {
  const result = {};

  if (!partial || Object.prototype.hasOwnProperty.call(body, "name")) {
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (name.length < 2 || name.length > 120) {
      throw new AppError(
        "Product name must be between 2 and 120 characters.",
        400
      );
    }
    result.name = name;
  }

  if (!partial || Object.prototype.hasOwnProperty.call(body, "description")) {
    const description =
      typeof body.description === "string" ? body.description.trim() : "";
    if (description.length < 10 || description.length > 1500) {
      throw new AppError(
        "Description must be between 10 and 1500 characters.",
        400
      );
    }
    result.description = description;
  }

  if (!partial || Object.prototype.hasOwnProperty.call(body, "price")) {
    const price = Number(body.price);
    if (!Number.isFinite(price) || price <= 0 || price > 100000) {
      throw new AppError("Price must be a valid positive number.", 400);
    }
    result.price = Math.round(price * 100) / 100;
  }

  if (!partial || Object.prototype.hasOwnProperty.call(body, "category")) {
    const category =
      typeof body.category === "string" ? body.category.trim() : "";
    if (!PRODUCT_CATEGORIES.includes(category)) {
      throw new AppError(
        `Invalid category. Allowed: ${PRODUCT_CATEGORIES.join(", ")}`,
        400
      );
    }
    result.category = category;
  }

  if (!partial || Object.prototype.hasOwnProperty.call(body, "image")) {
    const image = typeof body.image === "string" ? body.image.trim() : "";
    if (!/^https?:\/\/.+/i.test(image)) {
      throw new AppError("A valid product image URL is required.", 400);
    }
    result.image = image;
  }

  return result;
}

// GET /api/products/categories
router.get("/products/categories", (_req, res) => {
  res.json({
    success: true,
    message: "Categories fetched successfully.",
    data: { categories: PRODUCT_CATEGORIES },
  });
});

// GET /api/products/featured — Latest approved products for homepage
router.get("/products/featured", async (req, res, next) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 8, 1), 24);
    const db = await getDb();
    const docs = await db
      .collection("products")
      .find({ status: "approved" })
      .sort({ createdAt: -1 })
      .limit(limit)
      .toArray();

    const vendorMap = await findUsersByIds(
      db,
      docs.map((d) => d.vendorId)
    );

    return res.json({
      success: true,
      message: "Featured products fetched successfully.",
      data: {
        products: docs.map((d) => serializeProduct(d, vendorMap)),
      },
    });
  } catch (err) {
    return next(err);
  }
});

// GET /api/products — Public APPROVED menu listing with server-side filtering & pagination
router.get("/products", async (req, res, next) => {
  try {
    const page = Math.max(Number(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(Number(req.query.limit) || 12, 1), 48);
    const skip = (page - 1) * limit;

    const filter = { status: "approved" };

    const search =
      typeof req.query.search === "string" ? req.query.search.trim() : "";
    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      filter.$or = [{ name: rx }, { description: rx }, { category: rx }];
    }

    const category =
      typeof req.query.category === "string" ? req.query.category.trim() : "";
    if (category && category !== "All" && category !== "All Pizzas") {
      filter.category = category;
    }

    const minPrice =
      req.query.minPrice !== undefined && req.query.minPrice !== ""
        ? Number(req.query.minPrice)
        : null;
    const maxPrice =
      req.query.maxPrice !== undefined && req.query.maxPrice !== ""
        ? Number(req.query.maxPrice)
        : null;

    if (
      (minPrice !== null && Number.isFinite(minPrice) && minPrice >= 0) ||
      (maxPrice !== null && Number.isFinite(maxPrice) && maxPrice >= 0)
    ) {
      filter.price = {};
      if (minPrice !== null && Number.isFinite(minPrice) && minPrice >= 0) {
        filter.price.$gte = minPrice;
      }
      if (maxPrice !== null && Number.isFinite(maxPrice) && maxPrice >= 0) {
        filter.price.$lte = maxPrice;
      }
    }

    let sortSpec = { createdAt: -1 };
    switch (req.query.sort) {
      case "price-low":
        sortSpec = { price: 1, createdAt: -1 };
        break;
      case "price-high":
        sortSpec = { price: -1, createdAt: -1 };
        break;
      case "newest":
      default:
        sortSpec = { createdAt: -1 };
        break;
    }

    const db = await getDb();
    const collection = db.collection("products");

    const [docs, total] = await Promise.all([
      collection.find(filter).sort(sortSpec).skip(skip).limit(limit).toArray(),
      collection.countDocuments(filter),
    ]);

    const vendorMap = await findUsersByIds(
      db,
      docs.map((d) => d.vendorId)
    );

    return res.json({
      success: true,
      message: "Products fetched successfully.",
      data: {
        products: docs.map((d) => serializeProduct(d, vendorMap)),
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.max(Math.ceil(total / limit), 1),
        },
      },
    });
  } catch (err) {
    return next(err);
  }
});

// GET /api/products/:id — Public for approved; owner or admin may view pending/rejected
router.get("/products/:id", optionalAuth, async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      throw new AppError("Invalid product ID.", 400);
    }

    const db = await getDb();
    const doc = await db
      .collection("products")
      .findOne({ _id: new ObjectId(id) });

    if (!doc) {
      throw new AppError("Product not found.", 404);
    }

    const isOwner = req.user && req.user.id === String(doc.vendorId);
    const isAdmin = req.user && req.user.role === "admin";
    if (doc.status !== "approved" && !isOwner && !isAdmin) {
      throw new AppError("Product not found.", 404);
    }

    const vendorMap = await findUsersByIds(db, [doc.vendorId]);

    return res.json({
      success: true,
      message: "Product fetched successfully.",
      data: { product: serializeProduct(doc, vendorMap) },
    });
  } catch (err) {
    return next(err);
  }
});

// GET /api/vendor/products — Vendor's own products
router.get(
  "/vendor/products",
  ...requireAuth,
  requireRole("vendor"),
  async (req, res, next) => {
    try {
      const db = await getDb();
      const filter = { vendorId: req.user.id };

      if (
        typeof req.query.status === "string" &&
        ["pending", "approved", "rejected"].includes(req.query.status)
      ) {
        filter.status = req.query.status;
      }

      const docs = await db
        .collection("products")
        .find(filter)
        .sort({ createdAt: -1 })
        .toArray();

      const vendorMap = new Map([[req.user.id, req.user]]);

      return res.json({
        success: true,
        message: "Vendor products fetched successfully.",
        data: {
          products: docs.map((d) => serializeProduct(d, vendorMap)),
        },
      });
    } catch (err) {
      return next(err);
    }
  }
);

// POST /api/vendor/products — Create product (PREMIUM REQUIRED, always status: "pending")
router.post(
  "/vendor/products",
  ...requireAuth,
  requirePremiumVendor,
  async (req, res, next) => {
    try {
      const validated = validateProductInput(req.body || {});
      const now = new Date();

      const doc = {
        ...validated,
        vendorId: req.user.id,
        vendorSnapshot: {
          id: req.user.id,
          name: req.user.shopName || req.user.name,
          ownerName: req.user.name,
          image: req.user.image || null,
        },
        // Always pending on creation — never trust frontend approval status.
        status: "pending",
        rejectionReason: null,
        createdAt: now,
        updatedAt: now,
      };

      const db = await getDb();
      const result = await db.collection("products").insertOne(doc);
      const created = { ...doc, _id: result.insertedId };

      return res.status(201).json({
        success: true,
        message: "Product submitted for admin approval.",
        data: {
          product: serializeProduct(
            created,
            new Map([[req.user.id, req.user]])
          ),
        },
      });
    } catch (err) {
      return next(err);
    }
  }
);

// PATCH /api/vendor/products/:id — Update vendor's own product
router.patch(
  "/vendor/products/:id",
  ...requireAuth,
  requireRole("vendor"),
  async (req, res, next) => {
    try {
      const { id } = req.params;
      if (!ObjectId.isValid(id)) {
        throw new AppError("Invalid product ID.", 400);
      }

      const db = await getDb();
      const collection = db.collection("products");
      const existing = await collection.findOne({ _id: new ObjectId(id) });

      if (!existing) {
        throw new AppError("Product not found.", 404);
      }

      if (String(existing.vendorId) !== req.user.id) {
        throw new AppError("You can only edit your own products.", 403);
      }

      const updates = validateProductInput(req.body || {}, { partial: true });
      if (Object.keys(updates).length === 0) {
        throw new AppError("No fields provided to update.", 400);
      }

      // Check if meaningful product content changed; if previously approved, require re-approval.
      const changed = Object.keys(updates).some(
        (key) => existing[key] !== updates[key]
      );

      updates.updatedAt = new Date();
      if (changed && existing.status === "approved") {
        updates.status = "pending";
        updates.rejectionReason = null;
      } else if (existing.status === "rejected" && changed) {
        updates.status = "pending";
        updates.rejectionReason = null;
      }

      await collection.updateOne(
        { _id: existing._id, vendorId: req.user.id },
        { $set: updates }
      );
      const updated = await collection.findOne({ _id: existing._id });

      return res.json({
        success: true,
        message:
          updated.status === "pending" && existing.status === "approved"
            ? "Product updated and returned to pending for admin re-approval."
            : "Product updated successfully.",
        data: {
          product: serializeProduct(
            updated,
            new Map([[req.user.id, req.user]])
          ),
        },
      });
    } catch (err) {
      return next(err);
    }
  }
);

// DELETE /api/vendor/products/:id — Delete vendor's own product
router.delete(
  "/vendor/products/:id",
  ...requireAuth,
  requireRole("vendor"),
  async (req, res, next) => {
    try {
      const { id } = req.params;
      if (!ObjectId.isValid(id)) {
        throw new AppError("Invalid product ID.", 400);
      }

      const db = await getDb();
      const result = await db.collection("products").deleteOne({
        _id: new ObjectId(id),
        vendorId: req.user.id,
      });

      if (result.deletedCount === 0) {
        throw new AppError(
          "Product not found or you do not have permission to delete it.",
          404
        );
      }

      return res.json({
        success: true,
        message: "Product deleted successfully.",
      });
    } catch (err) {
      return next(err);
    }
  }
);

export default router;
