/**
 * Idempotently creates required MongoDB indexes for PizzaHub collections.
 */
export async function ensureIndexes(db) {
  const products = db.collection("products");
  const orders = db.collection("orders");
  const payments = db.collection("payments");

  await Promise.all([
    // Products indexes
    products.createIndex({ status: 1, createdAt: -1 }),
    products.createIndex({ status: 1, category: 1, price: 1 }),
    products.createIndex({ vendorId: 1, createdAt: -1 }),
    products.createIndex(
      { name: "text", description: "text", category: "text" },
      { name: "products_text_search" }
    ),

    // Orders indexes
    orders.createIndex({ customerId: 1, createdAt: -1 }),
    orders.createIndex({ vendorId: 1, status: 1, createdAt: -1 }),
    orders.createIndex({ status: 1, createdAt: -1 }),
    orders.createIndex({ productId: 1 }),

    // Payments indexes — unique Stripe Checkout Session ID guarantees idempotency
    payments.createIndex(
      { stripeSessionId: 1 },
      { unique: true, name: "unique_stripe_session_id" }
    ),
    payments.createIndex({ userId: 1, createdAt: -1 }),
    payments.createIndex({ paymentStatus: 1, createdAt: -1 }),
    payments.createIndex({ stripePaymentIntentId: 1 }, { sparse: true }),
  ]);
}
