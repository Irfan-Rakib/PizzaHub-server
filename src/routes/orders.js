import express from "express";
import { ObjectId } from "mongodb";
import { getDb } from "../config/db.js";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { AppError } from "../middleware/errorHandler.js";
import { findUsersByIds } from "../utils/userLookup.js";

const router = express.Router();

const VENDOR_ALLOWED_TRANSITIONS = {
  pending: new Set(["accepted", "cancelled"]),
  accepted: new Set(["completed", "cancelled"]),
  cancelled: new Set([]),
  completed: new Set([]),
};

function serializeOrder(doc, userMap = null) {
  const customer = userMap?.get(String(doc.customerId));
  const vendor = userMap?.get(String(doc.vendorId));

  return {
    id: String(doc._id),
    customerId: String(doc.customerId),
    customer: customer
      ? {
          id: customer.id,
          name: customer.name,
          email: customer.email,
          image: customer.image,
          phone: customer.phone || doc.deliveryPhone || "",
        }
      : doc.customerSnapshot || { id: String(doc.customerId), name: "Customer" },
    vendorId: String(doc.vendorId),
    vendor: vendor
      ? {
          id: vendor.id,
          name: vendor.shopName || vendor.name,
          ownerName: vendor.name,
          image: vendor.image,
        }
      : doc.vendorSnapshot || { id: String(doc.vendorId), name: "Pizza Shop" },
    productId: String(doc.productId),
    productName: doc.productName,
    productImage: doc.productImage,
    productCategory: doc.productCategory || "",
    unitPrice: Number(doc.unitPrice),
    quantity: Number(doc.quantity),
    totalAmount: Number(doc.totalAmount),
    deliveryAddress: doc.deliveryAddress || "",
    deliveryPhone: doc.deliveryPhone || "",
    notes: doc.notes || "",
    paymentMethod: doc.paymentMethod || "COD (Demo Payment)",
    paymentStatus: doc.paymentStatus || "demo_unpaid",
    status: doc.status,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

// POST /api/orders — Customer places an order (no real online payment; DB-authoritative pricing)
router.post(
  "/orders",
  ...requireAuth,
  requireRole("user"),
  async (req, res, next) => {
    try {
      const { productId, quantity, deliveryAddress, deliveryPhone, notes } =
        req.body || {};

      if (!productId || !ObjectId.isValid(String(productId))) {
        throw new AppError("A valid product ID is required.", 400);
      }

      const qty = Number(quantity);
      if (!Number.isInteger(qty) || qty < 1 || qty > 50) {
        throw new AppError("Quantity must be an integer between 1 and 50.", 400);
      }

      const address =
        typeof deliveryAddress === "string"
          ? deliveryAddress.trim()
          : req.user.address || "";
      if (!address) {
        throw new AppError("A delivery address is required.", 400);
      }
      if (address.length > 300) {
        throw new AppError(
          "Delivery address must be 300 characters or fewer.",
          400
        );
      }

      const phone =
        typeof deliveryPhone === "string"
          ? deliveryPhone.trim()
          : req.user.phone || "";
      if (!phone) {
        throw new AppError("A delivery phone number is required.", 400);
      }
      if (phone.length > 40) {
        throw new AppError("Phone number is too long.", 400);
      }

      const orderNotes = typeof notes === "string" ? notes.trim() : "";
      if (orderNotes.length > 400) {
        throw new AppError("Notes must be 400 characters or fewer.", 400);
      }

      const db = await getDb();
      const product = await db.collection("products").findOne({
        _id: new ObjectId(String(productId)),
        status: "approved",
      });

      if (!product) {
        throw new AppError(
          "This menu item is not available for ordering.",
          404
        );
      }

      // Price and total ALWAYS calculated from authoritative MongoDB product record
      const unitPrice = Math.round(Number(product.price) * 100) / 100;
      const totalAmount = Math.round(unitPrice * qty * 100) / 100;
      const now = new Date();

      const doc = {
        customerId: req.user.id,
        customerSnapshot: {
          id: req.user.id,
          name: req.user.name,
          email: req.user.email,
          image: req.user.image || null,
        },
        productId: String(product._id),
        vendorId: String(product.vendorId),
        vendorSnapshot: product.vendorSnapshot || {
          id: String(product.vendorId),
          name: "Pizza Shop",
        },
        productName: product.name,
        productImage: product.image,
        productCategory: product.category,
        unitPrice,
        quantity: qty,
        totalAmount,
        deliveryAddress: address,
        deliveryPhone: phone,
        notes: orderNotes,
        paymentMethod: "COD (Demo Payment)",
        paymentStatus: "demo_unpaid",
        status: "pending",
        createdAt: now,
        updatedAt: now,
      };

      const result = await db.collection("orders").insertOne(doc);
      const userMap = await findUsersByIds(db, [doc.customerId, doc.vendorId]);

      return res.status(201).json({
        success: true,
        message: "Order placed successfully (Demo Payment / Cash on Delivery).",
        data: {
          order: serializeOrder({ ...doc, _id: result.insertedId }, userMap),
        },
      });
    } catch (err) {
      return next(err);
    }
  }
);

// GET /api/orders/my — Customer order history
router.get(
  "/orders/my",
  ...requireAuth,
  requireRole("user"),
  async (req, res, next) => {
    try {
      const db = await getDb();
      const filter = { customerId: req.user.id };

      if (
        typeof req.query.status === "string" &&
        ["pending", "accepted", "cancelled", "completed"].includes(
          req.query.status
        )
      ) {
        filter.status = req.query.status;
      }

      const docs = await db
        .collection("orders")
        .find(filter)
        .sort({ createdAt: -1 })
        .toArray();

      const userMap = await findUsersByIds(
        db,
        docs.flatMap((d) => [d.customerId, d.vendorId])
      );

      return res.json({
        success: true,
        message: "Orders fetched successfully.",
        data: {
          orders: docs.map((d) => serializeOrder(d, userMap)),
        },
      });
    } catch (err) {
      return next(err);
    }
  }
);

// PATCH /api/orders/:id/cancel — Customer cancels their own pending order
router.patch(
  "/orders/:id/cancel",
  ...requireAuth,
  requireRole("user"),
  async (req, res, next) => {
    try {
      const { id } = req.params;
      if (!ObjectId.isValid(id)) {
        throw new AppError("Invalid order ID.", 400);
      }

      const db = await getDb();
      const collection = db.collection("orders");
      const order = await collection.findOne({ _id: new ObjectId(id) });

      if (!order) {
        throw new AppError("Order not found.", 404);
      }

      if (String(order.customerId) !== req.user.id) {
        throw new AppError("You can only cancel your own orders.", 403);
      }

      if (order.status !== "pending") {
        throw new AppError(
          `Cannot cancel an order that is already ${order.status}.`,
          400
        );
      }

      const result = await collection.findOneAndUpdate(
        {
          _id: order._id,
          customerId: req.user.id,
          status: "pending",
        },
        { $set: { status: "cancelled", updatedAt: new Date() } },
        { returnDocument: "after" }
      );

      if (!result) {
        throw new AppError("Order could not be cancelled.", 409);
      }

      const userMap = await findUsersByIds(db, [
        result.customerId,
        result.vendorId,
      ]);

      return res.json({
        success: true,
        message: "Order cancelled successfully.",
        data: { order: serializeOrder(result, userMap) },
      });
    } catch (err) {
      return next(err);
    }
  }
);

// GET /api/vendor/orders — Vendor incoming orders
router.get(
  "/vendor/orders",
  ...requireAuth,
  requireRole("vendor"),
  async (req, res, next) => {
    try {
      const db = await getDb();
      const filter = { vendorId: req.user.id };

      if (
        typeof req.query.status === "string" &&
        ["pending", "accepted", "cancelled", "completed"].includes(
          req.query.status
        )
      ) {
        filter.status = req.query.status;
      }

      const docs = await db
        .collection("orders")
        .find(filter)
        .sort({ createdAt: -1 })
        .toArray();

      const userMap = await findUsersByIds(
        db,
        docs.flatMap((d) => [d.customerId, d.vendorId])
      );

      return res.json({
        success: true,
        message: "Incoming orders fetched successfully.",
        data: {
          orders: docs.map((d) => serializeOrder(d, userMap)),
        },
      });
    } catch (err) {
      return next(err);
    }
  }
);

// PATCH /api/vendor/orders/:id/status — Accept / cancel / complete incoming order
router.patch(
  "/vendor/orders/:id/status",
  ...requireAuth,
  requireRole("vendor"),
  async (req, res, next) => {
    try {
      const { id } = req.params;
      if (!ObjectId.isValid(id)) {
        throw new AppError("Invalid order ID.", 400);
      }

      const nextStatus =
        typeof req.body?.status === "string"
          ? req.body.status.trim().toLowerCase()
          : "";

      if (!["accepted", "cancelled", "completed"].includes(nextStatus)) {
        throw new AppError(
          "Status must be one of: accepted, cancelled, completed.",
          400
        );
      }

      const db = await getDb();
      const collection = db.collection("orders");
      const order = await collection.findOne({ _id: new ObjectId(id) });

      if (!order) {
        throw new AppError("Order not found.", 404);
      }

      if (String(order.vendorId) !== req.user.id) {
        throw new AppError("You can only manage your own incoming orders.", 403);
      }

      const allowed = VENDOR_ALLOWED_TRANSITIONS[order.status];
      if (!allowed || !allowed.has(nextStatus)) {
        throw new AppError(
          `Invalid order status transition from '${order.status}' to '${nextStatus}'.`,
          400
        );
      }

      const updated = await collection.findOneAndUpdate(
        {
          _id: order._id,
          vendorId: req.user.id,
          status: order.status,
        },
        { $set: { status: nextStatus, updatedAt: new Date() } },
        { returnDocument: "after" }
      );

      if (!updated) {
        throw new AppError(
          "Order status changed concurrently. Please refresh and try again.",
          409
        );
      }

      const userMap = await findUsersByIds(db, [
        updated.customerId,
        updated.vendorId,
      ]);

      return res.json({
        success: true,
        message: `Order marked as ${nextStatus}.`,
        data: { order: serializeOrder(updated, userMap) },
      });
    } catch (err) {
      return next(err);
    }
  }
);

// GET /api/dashboard/user-stats — Customer dashboard statistics
router.get(
  "/dashboard/user-stats",
  ...requireAuth,
  requireRole("user"),
  async (req, res, next) => {
    try {
      const db = await getDb();
      const orders = db.collection("orders");
      const base = { customerId: req.user.id };

      const [totalOrders, pendingOrders, acceptedOrders, cancelledOrders, completedOrders, recentDocs] =
        await Promise.all([
          orders.countDocuments(base),
          orders.countDocuments({ ...base, status: "pending" }),
          orders.countDocuments({ ...base, status: "accepted" }),
          orders.countDocuments({ ...base, status: "cancelled" }),
          orders.countDocuments({ ...base, status: "completed" }),
          orders.find(base).sort({ createdAt: -1 }).limit(5).toArray(),
        ]);

      const userMap = await findUsersByIds(
        db,
        recentDocs.flatMap((d) => [d.customerId, d.vendorId])
      );

      return res.json({
        success: true,
        message: "User dashboard stats fetched successfully.",
        data: {
          stats: {
            totalOrders,
            pendingOrders,
            acceptedOrders,
            cancelledOrders,
            completedOrders,
          },
          recentOrders: recentDocs.map((d) => serializeOrder(d, userMap)),
        },
      });
    } catch (err) {
      return next(err);
    }
  }
);

// GET /api/dashboard/vendor-stats — Vendor dashboard statistics
router.get(
  "/dashboard/vendor-stats",
  ...requireAuth,
  requireRole("vendor"),
  async (req, res, next) => {
    try {
      const db = await getDb();
      const products = db.collection("products");
      const orders = db.collection("orders");
      const base = { vendorId: req.user.id };

      const [
        totalProducts,
        approvedProducts,
        pendingProducts,
        rejectedProducts,
        totalOrders,
        pendingOrders,
        acceptedOrders,
        cancelledOrders,
        completedOrders,
        recentOrderDocs,
      ] = await Promise.all([
        products.countDocuments(base),
        products.countDocuments({ ...base, status: "approved" }),
        products.countDocuments({ ...base, status: "pending" }),
        products.countDocuments({ ...base, status: "rejected" }),
        orders.countDocuments(base),
        orders.countDocuments({ ...base, status: "pending" }),
        orders.countDocuments({ ...base, status: "accepted" }),
        orders.countDocuments({ ...base, status: "cancelled" }),
        orders.countDocuments({ ...base, status: "completed" }),
        orders.find(base).sort({ createdAt: -1 }).limit(5).toArray(),
      ]);

      const userMap = await findUsersByIds(
        db,
        recentOrderDocs.flatMap((d) => [d.customerId, d.vendorId])
      );

      return res.json({
        success: true,
        message: "Vendor dashboard stats fetched successfully.",
        data: {
          stats: {
            totalProducts,
            approvedProducts,
            pendingProducts,
            rejectedProducts,
            totalOrders,
            pendingOrders,
            acceptedOrders,
            cancelledOrders,
            completedOrders,
            premium: req.user.premium,
          },
          recentOrders: recentOrderDocs.map((d) => serializeOrder(d, userMap)),
        },
      });
    } catch (err) {
      return next(err);
    }
  }
);

export default router;
