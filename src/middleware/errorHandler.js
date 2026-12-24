import { env } from "../config/env.js";

export class AppError extends Error {
  constructor(message, statusCode = 400, code = undefined) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.isOperational = true;
  }
}

export function notFoundHandler(req, res) {
  res.status(404).json({
    success: false,
    message: `Route not found: ${req.method} ${req.originalUrl}`,
  });
}

export function errorHandler(err, _req, res, _next) {
  let statusCode = err.statusCode || err.status || 500;
  let message = err.message || "Internal server error.";
  let code = err.code;

  // Multer file upload errors
  if (err.code === "LIMIT_FILE_SIZE") {
    statusCode = 400;
    message = "Uploaded file exceeds the maximum allowed size.";
  }

  // Stripe API client errors (avoid leaking raw internal details)
  if (err.type === "StripeInvalidRequestError") {
    statusCode = 400;
    message = "Invalid Stripe request. Check the session ID or configured Price ID.";
  } else if (err.type === "StripeAuthenticationError") {
    statusCode = 503;
    message = "Stripe authentication failed. Check STRIPE_SECRET_KEY on Express.";
  }

  // MongoDB topology / connection errors — log safely without exposing credentials
  if (
    err.name === "MongoTopologyClosedError" ||
    err.name === "MongoNetworkError" ||
    err.name === "MongoServerSelectionError"
  ) {
    console.error(`[MongoDB] ${err.name}: ${err.message}`);
    statusCode = 503;
    message = "Database service is temporarily unavailable. Please try again.";
  } else if (statusCode >= 500) {
    console.error("[Express Error]", err.name, err.message);
    if (env.isProd) {
      message = "Something went wrong on the server.";
    }
  }

  const payload = {
    success: false,
    message,
    ...(code && typeof code === "string" ? { code } : {}),
  };

  if (!env.isProd && err.stack && statusCode >= 500) {
    payload.stack = err.stack;
  }

  res.status(statusCode).json(payload);
}
