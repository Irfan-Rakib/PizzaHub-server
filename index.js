import express from "express";
import cors from "cors";
import { env, logMissingConfigWarnings } from "./src/config/env.js";
import { closeMongoDB, connectToMongoDB } from "./src/config/db.js";
import { errorHandler, notFoundHandler } from "./src/middleware/errorHandler.js";
import { generalLimiter } from "./src/middleware/rateLimit.js";
import usersRouter from "./src/routes/users.js";
import uploadsRouter from "./src/routes/uploads.js";
import productsRouter from "./src/routes/products.js";
import ordersRouter from "./src/routes/orders.js";
import stripeRouter from "./src/routes/stripe.js";
import adminRouter from "./src/routes/admin.js";

const app = express();

// Trust first proxy (Vercel / reverse proxy) for accurate rate-limiting IP headers
app.set("trust proxy", 1);

// Strict CORS configuration allowing only configured frontend origins
const corsOptions = {
  origin(origin, callback) {
    // Allow non-browser requests (curl, server-to-server health checks)
    if (!origin) return callback(null, true);
    const normalized = origin.replace(/\/+$/, "");
    if (env.frontendUrls.includes(normalized)) {
      return callback(null, true);
    }
    return callback(new Error(`CORS origin not allowed: ${origin}`));
  },
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Authorization", "Content-Type"],
  credentials: false, // JWT Bearer authentication only; Better Auth cookies stay in Next.js
  maxAge: 600,
};

app.use(cors(corsOptions));
app.options(/.*/, cors(corsOptions));

app.use(express.json({ limit: "1mb" }));
app.use(generalLimiter);

// Health check
app.get("/", (_req, res) => {
  res.json({
    success: true,
    message: "PizzaHub Express API is running.",
    data: {
      service: "pizzahub-server",
      authMode: "jose-jwks-jwt",
      webhooksEnabled: false,
      environment: env.nodeEnv,
    },
  });
});

app.get("/api/health", async (_req, res) => {
  try {
    const client = await connectToMongoDB();
    await client.db(env.mongodbDatabase).command({ ping: 1 });
    return res.json({
      success: true,
      message: "API and database are healthy.",
      data: { database: "connected" },
    });
  } catch {
    return res.status(503).json({
      success: false,
      message: "Database connection unavailable.",
    });
  }
});

// Marketplace API routes (Zero Better Auth inside Express)
app.use("/api/users", usersRouter);
app.use("/api/uploads", uploadsRouter);
app.use("/api", productsRouter);
app.use("/api", ordersRouter);
app.use("/api/stripe", stripeRouter);
app.use("/api/admin", adminRouter);

// Centralized 404 and error handling
app.use(notFoundHandler);
app.use(errorHandler);

// Start persistent HTTP server ONLY when not running inside Vercel serverless runtime.
let server = null;

async function startPersistentServer() {
  try {
    logMissingConfigWarnings();
    await connectToMongoDB();
    console.log("Connected to MongoDB singleton successfully.");
    server = app.listen(env.port, () => {
      console.log(`PizzaHub Express API listening on port ${env.port}`);
    });
  } catch (err) {
    console.error("Failed to start PizzaHub Express API:", err.message);
    process.exit(1);
  }
}

async function gracefulShutdown(signal) {
  console.log(`Received ${signal}. Shutting down gracefully...`);
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await closeMongoDB();
  process.exit(0);
}

if (!env.isVercel) {
  startPersistentServer();
  process.on("SIGINT", () => gracefulShutdown("SIGINT"));
  process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
}

export default app;
