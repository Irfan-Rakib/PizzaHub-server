import express from "express";
import { ObjectId } from "mongodb";
import { getDb } from "../config/db.js";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { AppError } from "../middleware/errorHandler.js";
import {
  buildUserIdFilter,
  findUsersByIds,
  getNormalizedUserId,
  getUserCollection,
  sanitizeUser,
} from "../utils/userLookup.js";

const router = express.Router();

// Every admin route requires a verified JWT + live MongoDB role === "admin"
router.use(...requireAuth, requireRole("admin"));

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function serializeProductAdmin(doc, vendorMap) {
  const vendor = vendorMap?.get(String(doc.vendorId));
  return {
    id: String(doc._id),
    name: doc.name,
    description: doc.description,
    price: Number(doc.price),
    category: doc.category,
    image: doc.image,
    vendorId: String(doc.vendorId),
    vendor: vendor
      ? {
          id: vendor.id,
          name: vendor.shopName || vendor.name,
          ownerName: vendor.name,
          email: vendor.email,
          image: vendor.image,
          premium: vendor.premium,
        }
      : doc.vendorSnapshot || { id: String(doc.vendorId), name: "Vendor" },
    status: doc.status,
    rejectionReason: doc.rejectionReason || null,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

// GET /api/admin/stats
router.get("/stats", async (_req, res, next) => {
  try {
    const db = await getDb();
    const users = await getUserCollection(db);
    const products = db.collection("products");
    const orders = db.collection("orders");
    const payments = db.collection("payments");

    const [
      totalUsers,
      totalVendors,
      totalCustomers,
      totalPremiumVendors,
      totalProducts,
      pendingProducts,
      approvedProducts,
      rejectedProducts,
      totalOrders,
      pendingOrders,
      acceptedOrders,
      completedOrders,
      cancelledOrders,
      paidPayments,
    ] = await Promise.all([
      users.countDocuments({}),
      users.countDocuments({ role: "vendor" }),
      users.countDocuments({
        $or: [{ role: "user" }, { role: { $exists: false } }],
      }),
      users.countDocuments({ role: "vendor", premium: true }),
      products.countDocuments({}),
      products.countDocuments({ status: "pending" }),
      products.countDocuments({ status: "approved" }),
      products.countDocuments({ status: "rejected" }),
      orders.countDocuments({}),
      orders.countDocuments({ status: "pending" }),
      orders.countDocuments({ status: "accepted" }),
      orders.countDocuments({ status: "completed" }),
      orders.countDocuments({ status: "cancelled" }),
      payments.find({ paymentStatus: "paid" }).toArray(),
    ]);

    const totalRevenueCents = paidPayments.reduce(
      (sum, p) => sum + (Number(p.amount) || 0),
      0
    );

    return res.json({
      success: true,
      message: "Admin statistics fetched successfully.",
      data: {
        stats: {
          totalUsers,
          totalVendors,
          totalCustomers,
          totalPremiumVendors,
          totalProducts,
          pendingProducts,
          approvedProducts,
          rejectedProducts,
          totalOrders,
          pendingOrders,
          acceptedOrders,
          completedOrders,
          cancelledOrders,
          totalPaidPayments: paidPayments.length,
          totalPremiumRevenueCents: totalRevenueCents,
        },
      },
    });
  } catch (err) {
    return next(err);
  }
});

// GET /api/admin/users
router.get("/users", async (req, res, next) => {
  try {
    const db = await getDb();
    const users = await getUserCollection(db);

    const page = Math.max(Number(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100);
    const skip = (page - 1) * limit;

    const filter = {};
    if (
      typeof req.query.role === "string" &&
      ["user", "vendor", "admin"].includes(req.query.role)
    ) {
      if (req.query.role === "user") {
        filter.$or = [{ role: "user" }, { role: { $exists: false } }];
      } else {
        filter.role = req.query.role;
      }
    }

    if (req.query.premium === "true") {
      filter.premium = true;
    } else if (req.query.premium === "false") {
      filter.premium = { $ne: true };
    }

    const search =
      typeof req.query.search === "string" ? req.query.search.trim() : "";
    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      const searchClause = [{ name: rx }, { email: rx }, { shopName: rx }];
      if (filter.$or) {
        filter.$and = [{ $or: filter.$or }, { $or: searchClause }];
        delete filter.$or;
      } else {
        filter.$or = searchClause;
      }
    }

    const [docs, total] = await Promise.all([
      users
        .find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
      users.countDocuments(filter),
    ]);

    return res.json({
      success: true,
      message: "Users fetched successfully.",
      data: {
        users: docs.map(sanitizeUser),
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

// GET /api/admin/users/:id
router.get("/users/:id", async (req, res, next) => {
  try {
    const db = await getDb();
    const users = await getUserCollection(db);
    const doc = await users.findOne(buildUserIdFilter(req.params.id));

    if (!doc) {
      throw new AppError("User not found.", 404);
    }

    const userId = getNormalizedUserId(doc);
    const [productCount, orderCount] = await Promise.all([
      db.collection("products").countDocuments({ vendorId: userId }),
      db
        .collection("orders")
        .countDocuments({
          $or: [{ customerId: userId }, { vendorId: userId }],
        }),
    ]);

    return res.json({
      success: true,
      message: "User details fetched successfully.",
      data: {
        user: sanitizeUser(doc),
        metrics: { productCount, orderCount },
      },
    });
  } catch (err) {
    return next(err);
  }
});

// GET /api/admin/vendors
router.get("/vendors", async (req, res, next) => {
  try {
    const db = await getDb();
    const users = await getUserCollection(db);

    const filter = { role: "vendor" };
    if (req.query.premium === "true") filter.premium = true;
    if (req.query.premium === "false") filter.premium = { $ne: true };
    const search =
      typeof req.query.search === "string" ? req.query.search.trim() : "";
    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      filter.$or = [{ name: rx }, { email: rx }, { shopName: rx }];
    }

    const docs = await users.find(filter).sort({ createdAt: -1 }).toArray();
    const vendorIds = docs.map(getNormalizedUserId).filter(Boolean);

    const productCounts = await db
      .collection("products")
      .aggregate([
        { $match: { vendorId: { $in: vendorIds } } },
        {
          $group: {
            _id: { vendorId: "$vendorId", status: "$status" },
            count: { $sum: 1 },
          },
        },
      ])
      .toArray();

    const statsMap = new Map();
    for (const row of productCounts) {
      const vid = String(row._id.vendorId);
      const current = statsMap.get(vid) || {
        total: 0,
        approved: 0,
        pending: 0,
        rejected: 0,
      };
      current.total += row.count;
      if (current[row._id.status] !== undefined) {
        current[row._id.status] += row.count;
      }
      statsMap.set(vid, current);
    }

    return res.json({
      success: true,
      message: "Vendors fetched successfully.",
      data: {
        vendors: docs.map((d) => {
          const sanitized = sanitizeUser(d);
          return {
            ...sanitized,
            productStats: statsMap.get(sanitized.id) || {
              total: 0,
              approved: 0,
              pending: 0,
              rejected: 0,
            },
          };
        }),
      },
    });
  } catch (err) {
    return next(err);
  }
});

// GET /api/admin/customers
router.get("/customers", async (req, res, next) => {
  try {
    const db = await getDb();
    const users = await getUserCollection(db);

    const filter = {
      $or: [{ role: "user" }, { role: { $exists: false } }],
    };
    const search =
      typeof req.query.search === "string" ? req.query.search.trim() : "";
    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      filter.$and = [{ $or: filter.$or }, { $or: [{ name: rx }, { email: rx }] }];
      delete filter.$or;
    }

    const docs = await users.find(filter).sort({ createdAt: -1 }).toArray();
    const customerIds = docs.map(getNormalizedUserId).filter(Boolean);

    const orderCounts = await db
      .collection("orders")
      .aggregate([
        { $match: { customerId: { $in: customerIds } } },
        {
          $group: {
            _id: "$customerId",
            count: { $sum: 1 },
            totalSpent: { $sum: "$totalAmount" },
          },
        },
      ])
      .toArray();

    const statsMap = new Map(
      orderCounts.map((r) => [
        String(r._id),
        { orderCount: r.count, totalSpent: Math.round((r.totalSpent || 0) * 100) / 100 },
      ])
    );

    return res.json({
      success: true,
      message: "Customers fetched successfully.",
      data: {
        customers: docs.map((d) => {
          const sanitized = sanitizeUser(d);
          return {
            ...sanitized,
            orderStats: statsMap.get(sanitized.id) || {
              orderCount: 0,
              totalSpent: 0,
            },
          };
        }),
      },
    });
  } catch (err) {
    return next(err);
  }
});

// GET /api/admin/products/pending
router.get("/products/pending", async (_req, res, next) => {
  try {
    const db = await getDb();
    const docs = await db
      .collection("products")
      .find({ status: "pending" })
      .sort({ createdAt: -1 })
      .toArray();
    const vendorMap = await findUsersByIds(
      db,
      docs.map((d) => d.vendorId)
    );

    return res.json({
      success: true,
      message: "Pending products fetched successfully.",
      data: {
        products: docs.map((d) => serializeProductAdmin(d, vendorMap)),
      },
    });
  } catch (err) {
    return next(err);
  }
});

// GET /api/admin/products
router.get("/products", async (req, res, next) => {
  try {
    const db = await getDb();
    const filter = {};

    if (
      typeof req.query.status === "string" &&
      ["pending", "approved", "rejected"].includes(req.query.status)
    ) {
      filter.status = req.query.status;
    }

    const search =
      typeof req.query.search === "string" ? req.query.search.trim() : "";
    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      filter.$or = [{ name: rx }, { category: rx }, { description: rx }];
    }

    const docs = await db
      .collection("products")
      .find(filter)
      .sort({ createdAt: -1 })
      .toArray();
    const vendorMap = await findUsersByIds(
      db,
      docs.map((d) => d.vendorId)
    );

    return res.json({
      success: true,
      message: "All products fetched successfully.",
      data: {
        products: docs.map((d) => serializeProductAdmin(d, vendorMap)),
      },
    });
  } catch (err) {
    return next(err);
  }
});

// PATCH /api/admin/products/:id/approve
router.patch("/products/:id/approve", async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      throw new AppError("Invalid product ID.", 400);
    }

    const db = await getDb();
    const updated = await db.collection("products").findOneAndUpdate(
      { _id: new ObjectId(id) },
      {
        $set: {
          status: "approved",
          rejectionReason: null,
          reviewedAt: new Date(),
          reviewedBy: req.user.id,
          updatedAt: new Date(),
        },
      },
      { returnDocument: "after" }
    );

    if (!updated) {
      throw new AppError("Product not found.", 404);
    }

    const vendorMap = await findUsersByIds(db, [updated.vendorId]);
    return res.json({
      success: true,
      message: "Product approved and published to the menu.",
      data: { product: serializeProductAdmin(updated, vendorMap) },
    });
  } catch (err) {
    return next(err);
  }
});

// PATCH /api/admin/products/:id/reject
router.patch("/products/:id/reject", async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      throw new AppError("Invalid product ID.", 400);
    }

    const reason =
      typeof req.body?.reason === "string"
        ? req.body.reason.trim().slice(0, 300)
        : "";

    const db = await getDb();
    const updated = await db.collection("products").findOneAndUpdate(
      { _id: new ObjectId(id) },
      {
        $set: {
          status: "rejected",
          rejectionReason: reason || "Does not meet marketplace guidelines.",
          reviewedAt: new Date(),
          reviewedBy: req.user.id,
          updatedAt: new Date(),
        },
      },
      { returnDocument: "after" }
    );

    if (!updated) {
      throw new AppError("Product not found.", 404);
    }

    const vendorMap = await findUsersByIds(db, [updated.vendorId]);
    return res.json({
      success: true,
      message: "Product rejected.",
      data: { product: serializeProductAdmin(updated, vendorMap) },
    });
  } catch (err) {
    return next(err);
  }
});

// GET /api/admin/orders
router.get("/orders", async (req, res, next) => {
  try {
    const db = await getDb();
    const filter = {};

    if (
      typeof req.query.status === "string" &&
      ["pending", "accepted", "cancelled", "completed"].includes(
        req.query.status
      )
    ) {
      filter.status = req.query.status;
    }

    const search =
      typeof req.query.search === "string" ? req.query.search.trim() : "";
    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      filter.$or = [
        { productName: rx },
        { "customerSnapshot.name": rx },
        { "customerSnapshot.email": rx },
        { "vendorSnapshot.name": rx },
      ];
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
      message: "All orders fetched successfully.",
      data: {
        orders: docs.map((d) => {
          const customer = userMap.get(String(d.customerId));
          const vendor = userMap.get(String(d.vendorId));
          return {
            id: String(d._id),
            productId: String(d.productId),
            productName: d.productName,
            productImage: d.productImage,
            unitPrice: Number(d.unitPrice),
            quantity: Number(d.quantity),
            totalAmount: Number(d.totalAmount),
            status: d.status,
            paymentMethod: d.paymentMethod || "COD (Demo Payment)",
            paymentStatus: d.paymentStatus || "demo_unpaid",
            customer: customer || d.customerSnapshot,
            vendor: vendor
              ? {
                  id: vendor.id,
                  name: vendor.shopName || vendor.name,
                  email: vendor.email,
                }
              : d.vendorSnapshot,
            createdAt: d.createdAt,
            updatedAt: d.updatedAt,
          };
        }),
      },
    });
  } catch (err) {
    return next(err);
  }
});

// GET /api/admin/payments — Read-only payment records inspection
router.get("/payments", async (req, res, next) => {
  try {
    const db = await getDb();
    const filter = {};

    if (
      typeof req.query.status === "string" &&
      ["paid", "open", "expired", "unpaid"].includes(req.query.status)
    ) {
      filter.paymentStatus = req.query.status;
    }

    const search =
      typeof req.query.search === "string" ? req.query.search.trim() : "";
    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      filter.$or = [
        { userEmail: rx },
        { userName: rx },
        { stripeSessionId: rx },
        { stripePaymentIntentId: rx },
      ];
    }

    const docs = await db
      .collection("payments")
      .find(filter)
      .sort({ createdAt: -1 })
      .toArray();

    return res.json({
      success: true,
      message: "Payment records fetched successfully.",
      data: {
        payments: docs.map((p) => ({
          id: String(p._id),
          userId: p.userId,
          userName: p.userName || "",
          userEmail: p.userEmail || "",
          stripeSessionId: p.stripeSessionId,
          stripePaymentIntentId: p.stripePaymentIntentId || null,
          priceId: p.priceId,
          amount: p.amount,
          currency: p.currency,
          paymentStatus: p.paymentStatus,
          premiumActivated: Boolean(p.premiumActivated),
          duplicatePaymentReview: Boolean(p.duplicatePaymentReview),
          createdAt: p.createdAt,
          verifiedAt: p.verifiedAt || null,
        })),
      },
    });
  } catch (err) {
    return next(err);
  }
});

export default router;
