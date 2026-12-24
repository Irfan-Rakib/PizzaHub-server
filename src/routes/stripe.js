import express from "express";
import Stripe from "stripe";
import { env } from "../config/env.js";
import { getDb } from "../config/db.js";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { AppError } from "../middleware/errorHandler.js";
import { paymentLimiter } from "../middleware/rateLimit.js";
import {
  buildUserIdFilter,
  getUserCollection,
  sanitizeUser,
} from "../utils/userLookup.js";

const router = express.Router();

let stripeInstance = null;

function getStripe() {
  if (!env.stripeSecretKey) {
    throw new AppError(
      "Stripe is not configured on the Express server (STRIPE_SECRET_KEY missing).",
      503
    );
  }
  if (!stripeInstance) {
    stripeInstance = new Stripe(env.stripeSecretKey);
  }
  return stripeInstance;
}

function getConfiguredPriceId() {
  if (!env.stripePriceId) {
    throw new AppError(
      "Stripe Price ID is not configured on the Express server (STRIPE_PRICE_ID missing).",
      503
    );
  }
  return env.stripePriceId;
}

function getRedirectOrigin(req) {
  const originHeader =
    typeof req.headers.origin === "string"
      ? req.headers.origin.replace(/\/+$/, "")
      : "";
  if (originHeader && env.frontendUrls.includes(originHeader)) {
    return originHeader;
  }
  return env.primaryFrontendUrl;
}

// POST /api/stripe/create-checkout-session — One-time Vendor Premium Checkout (NO WEBHOOKS)
router.post(
  "/create-checkout-session",
  paymentLimiter,
  ...requireAuth,
  requireRole("vendor"),
  async (req, res, next) => {
    try {
      if (req.user.premium) {
        return res.status(409).json({
          success: false,
          code: "ALREADY_PREMIUM",
          message: "Your vendor account already has lifetime Premium access.",
        });
      }

      const stripe = getStripe();
      const priceId = getConfiguredPriceId();
      const db = await getDb();
      const payments = db.collection("payments");

      // Verify configured Price ID exists and is a one-time payment price.
      const price = await stripe.prices.retrieve(priceId);
      if (!price || !price.active) {
        throw new AppError(
          "The configured Stripe Premium price is not active.",
          503
        );
      }
      if (price.type !== "one_time") {
        throw new AppError(
          "The configured Stripe Price must be a one-time payment price.",
          503
        );
      }

      // Reuse an existing open Checkout Session to prevent duplicate active checkouts.
      const existingPending = await payments.findOne(
        {
          userId: req.user.id,
          paymentStatus: "open",
          priceId,
          createdAt: { $gt: new Date(Date.now() - 23 * 60 * 60 * 1000) },
        },
        { sort: { createdAt: -1 } }
      );

      if (existingPending?.stripeSessionId) {
        try {
          const existingSession = await stripe.checkout.sessions.retrieve(
            existingPending.stripeSessionId
          );
          if (
            existingSession.status === "open" &&
            existingSession.url &&
            existingSession.payment_status === "unpaid"
          ) {
            return res.json({
              success: true,
              message: "Resuming your active Premium checkout session.",
              data: {
                sessionId: existingSession.id,
                url: existingSession.url,
                reused: true,
              },
            });
          }
          if (existingSession.status === "expired") {
            await payments.updateOne(
              { stripeSessionId: existingSession.id },
              { $set: { paymentStatus: "expired", updatedAt: new Date() } }
            );
          }
        } catch {
          // If retrieving the old session fails, continue creating a fresh one.
        }
      }

      const origin = getRedirectOrigin(req);
      // 2-minute idempotency window guards against accidental double-clicks.
      const idempotencyBucket = Math.floor(Date.now() / (2 * 60 * 1000));
      const idempotencyKey = `premium-checkout-${req.user.id}-${idempotencyBucket}`;

      const session = await stripe.checkout.sessions.create(
        {
          mode: "payment",
          customer_email: req.user.email,
          client_reference_id: req.user.id,
          line_items: [
            {
              price: priceId,
              quantity: 1,
            },
          ],
          metadata: {
            userId: req.user.id,
            email: req.user.email,
            purpose: "vendor_premium",
          },
          payment_intent_data: {
            receipt_email: req.user.email,
            metadata: {
              userId: req.user.id,
              email: req.user.email,
              purpose: "vendor_premium",
            },
          },
          success_url: `${origin}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
          cancel_url: `${origin}/payment/cancel`,
        },
        { idempotencyKey }
      );

      const now = new Date();
      await payments.updateOne(
        { stripeSessionId: session.id },
        {
          $setOnInsert: {
            userId: req.user.id,
            userEmail: req.user.email,
            userName: req.user.name,
            stripeSessionId: session.id,
            stripePaymentIntentId:
              typeof session.payment_intent === "string"
                ? session.payment_intent
                : null,
            priceId,
            amount: price.unit_amount ?? session.amount_total ?? 0,
            currency: (price.currency || session.currency || "usd").toLowerCase(),
            paymentStatus: "open",
            premiumActivated: false,
            duplicatePaymentReview: false,
            createdAt: now,
          },
          $set: { updatedAt: now },
        },
        { upsert: true }
      );

      return res.json({
        success: true,
        message: "Stripe Checkout session created.",
        data: {
          sessionId: session.id,
          url: session.url,
        },
      });
    } catch (err) {
      return next(err);
    }
  }
);

// POST /api/stripe/verify-payment — Independently verifies Stripe session (NO WEBHOOKS)
router.post(
  "/verify-payment",
  paymentLimiter,
  ...requireAuth,
  requireRole("vendor"),
  async (req, res, next) => {
    try {
      const sessionId =
        typeof req.body?.sessionId === "string"
          ? req.body.sessionId.trim()
          : "";

      if (!sessionId || !sessionId.startsWith("cs_")) {
        throw new AppError("A valid Stripe Checkout Session ID is required.", 400);
      }

      const stripe = getStripe();
      const expectedPriceId = getConfiguredPriceId();
      const db = await getDb();
      const payments = db.collection("payments");
      const users = await getUserCollection(db);

      const [session, expectedPrice] = await Promise.all([
        stripe.checkout.sessions.retrieve(sessionId, {
          expand: ["line_items.data.price", "payment_intent"],
        }),
        stripe.prices.retrieve(expectedPriceId),
      ]);

      if (!session) {
        throw new AppError("Stripe Checkout Session not found.", 404);
      }

      // Verify ownership strictly from trusted Stripe session metadata & client_reference_id
      const metadataUserId = session.metadata?.userId;
      if (
        metadataUserId !== req.user.id ||
        session.client_reference_id !== req.user.id
      ) {
        throw new AppError(
          "This payment session does not belong to your account.",
          403
        );
      }

      const sessionEmail = (
        session.customer_details?.email ||
        session.customer_email ||
        session.metadata?.email ||
        ""
      )
        .trim()
        .toLowerCase();

      if (sessionEmail && sessionEmail !== req.user.email.trim().toLowerCase()) {
        throw new AppError(
          "Payment session email does not match your authenticated account.",
          403
        );
      }

      if (session.mode !== "payment") {
        throw new AppError("Invalid Stripe Checkout mode.", 400);
      }

      const lineItems = session.line_items?.data || [];
      if (lineItems.length !== 1) {
        throw new AppError("Unexpected line items in payment session.", 400);
      }

      const lineItem = lineItems[0];
      const usedPriceId =
        typeof lineItem.price === "string" ? lineItem.price : lineItem.price?.id;

      if (usedPriceId !== expectedPriceId) {
        throw new AppError("Payment session does not match Premium price.", 400);
      }

      if (lineItem.quantity !== 1) {
        throw new AppError("Invalid Premium purchase quantity.", 400);
      }

      if (
        expectedPrice.unit_amount !== null &&
        session.amount_total !== expectedPrice.unit_amount
      ) {
        throw new AppError(
          "Paid amount does not match the configured Premium price.",
          400
        );
      }

      if (
        (session.currency || "").toLowerCase() !==
        (expectedPrice.currency || "").toLowerCase()
      ) {
        throw new AppError(
          "Payment currency does not match the configured Premium price.",
          400
        );
      }

      // Never activate Premium for unpaid/open/expired sessions.
      if (session.payment_status !== "paid") {
        await payments.updateOne(
          { stripeSessionId: session.id },
          {
            $set: {
              paymentStatus: session.payment_status || session.status || "unpaid",
              updatedAt: new Date(),
            },
          }
        );

        return res.status(202).json({
          success: true,
          message:
            session.status === "expired"
              ? "This checkout session has expired."
              : "Payment is still processing or incomplete.",
          data: {
            verified: false,
            paymentStatus: session.payment_status,
            sessionStatus: session.status,
            user: req.user,
          },
        });
      }

      const paymentIntentId =
        typeof session.payment_intent === "string"
          ? session.payment_intent
          : session.payment_intent?.id || null;

      const now = new Date();

      // Check existing payment record for idempotency
      const existingRecord = await payments.findOne({
        stripeSessionId: session.id,
      });

      if (existingRecord?.premiumActivated) {
        const refreshedUser = await users.findOne(buildUserIdFilter(req.user.id));
        if (refreshedUser?.premium) {
          return res.json({
            success: true,
            message: "Payment already verified. Vendor Premium is active.",
            data: {
              verified: true,
              alreadyVerified: true,
              paymentStatus: "paid",
              user: sanitizeUser(refreshedUser),
            },
          });
        }
      }

      // Atomically activate Premium only if not already activated by another session.
      const activationResult = await users.findOneAndUpdate(
        {
          ...buildUserIdFilter(req.user.id),
          premium: { $ne: true },
        },
        {
          $set: {
            premium: true,
            premiumActivatedAt: now,
            premiumStripeSessionId: session.id,
            premiumPaymentIntentId: paymentIntentId,
            updatedAt: now,
          },
        },
        { returnDocument: "after" }
      );

      const activatedByThisSession = Boolean(activationResult);
      const currentUserDoc =
        activationResult ||
        (await users.findOne(buildUserIdFilter(req.user.id)));

      // Only the session that performed the atomic activation marks premiumActivated=true.
      // Any other paid session for an already-Premium vendor is flagged for admin review.
      const duplicatePaid = !activatedByThisSession;

      await payments.updateOne(
        { stripeSessionId: session.id },
        {
          $set: {
            userId: req.user.id,
            userEmail: req.user.email,
            userName: req.user.name,
            stripePaymentIntentId: paymentIntentId,
            priceId: expectedPriceId,
            amount: session.amount_total,
            currency: (session.currency || "").toLowerCase(),
            paymentStatus: "paid",
            verifiedAt: now,
            premiumActivated: activatedByThisSession,
            duplicatePaymentReview: duplicatePaid,
            updatedAt: now,
          },
          $setOnInsert: {
            stripeSessionId: session.id,
            createdAt: now,
          },
        },
        { upsert: true }
      );

      return res.json({
        success: true,
        message: duplicatePaid
          ? "Payment recorded and flagged for admin review because your account already has active Premium."
          : "Payment verified successfully! Lifetime Vendor Premium is now active.",
        data: {
          verified: true,
          duplicatePaymentReview: duplicatePaid,
          paymentStatus: "paid",
          user: sanitizeUser(currentUserDoc),
        },
      });
    } catch (err) {
      return next(err);
    }
  }
);

// GET /api/stripe/status — Vendor Premium status & own payment history
router.get(
  "/status",
  ...requireAuth,
  requireRole("vendor"),
  async (req, res, next) => {
    try {
      const db = await getDb();
      const paymentDocs = await db
        .collection("payments")
        .find({ userId: req.user.id })
        .sort({ createdAt: -1 })
        .toArray();

      return res.json({
        success: true,
        message: "Payment status fetched successfully.",
        data: {
          premium: req.user.premium,
          premiumActivatedAt: req.user.premiumActivatedAt || null,
          payments: paymentDocs.map((p) => ({
            id: String(p._id),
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
  }
);

export default router;
