import { jwtVerify, createRemoteJWKSet } from "jose";
import { env } from "../config/env.js";
import { getDb } from "../config/db.js";
import { findUserById, sanitizeUser } from "../utils/userLookup.js";

// Module-scope JWKS resolver so jose caches public signing keys and handles key rotation.
let jwks = null;
try {
  jwks = createRemoteJWKSet(new URL(env.authJwksUrl), {
    cacheMaxAge: 10 * 60 * 1000,
    cooldownDuration: 30 * 1000,
  });
} catch {
  console.error("[Auth Config] Invalid AUTH_JWKS_URL:", env.authJwksUrl);
}

function extractBearerToken(req) {
  const authorization = req.headers.authorization;
  if (!authorization || !authorization.startsWith("Bearer ")) {
    return null;
  }
  const token = authorization.slice(7).trim();
  return token || null;
}

async function verifyToken(token) {
  if (!jwks) {
    throw new Error("JWKS resolver is not initialized.");
  }
  const { payload } = await jwtVerify(token, jwks, {
    issuer: env.authIssuer,
    audience: env.authAudience,
    algorithms: [env.authJwtAlgorithm],
  });

  if (!payload.sub) {
    throw new Error("Token is missing sub claim.");
  }

  return payload;
}

/**
 * Verifies the Better Auth JWT using jose + remote JWKS endpoint.
 * Never imports or uses Better Auth inside Express.
 */
export const authenticateJWT = async (req, res, next) => {
  try {
    const token = extractBearerToken(req);
    if (!token) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    const payload = await verifyToken(token);
    req.auth = {
      userId: String(payload.sub),
      payload,
    };
    return next();
  } catch {
    return res.status(401).json({
      success: false,
      message: "Invalid or expired authentication token.",
    });
  }
};

/**
 * Optional auth middleware for public routes that enhance responses when signed in.
 */
export const optionalAuth = async (req, _res, next) => {
  try {
    const token = extractBearerToken(req);
    if (!token) return next();

    const payload = await verifyToken(token);
    const db = await getDb();
    const userDoc = await findUserById(db, String(payload.sub));
    if (userDoc && !userDoc.banned) {
      req.auth = { userId: String(payload.sub), payload };
      req.userDoc = userDoc;
      req.user = sanitizeUser(userDoc);
    }
  } catch {
    // Ignore invalid optional token on public routes
  }
  return next();
};

/**
 * Loads the live user record from MongoDB so role, premium, and account status
 * are ALWAYS authoritative from the database — never trusted from JWT claims.
 */
export const attachCurrentUser = async (req, res, next) => {
  try {
    if (!req.auth?.userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    const db = await getDb();
    const userDoc = await findUserById(db, req.auth.userId);

    if (!userDoc) {
      return res.status(404).json({
        success: false,
        message: "Authenticated user account not found.",
      });
    }

    if (userDoc.banned) {
      return res.status(403).json({
        success: false,
        message: "Your account has been restricted.",
      });
    }

    req.userDoc = userDoc;
    req.user = sanitizeUser(userDoc);
    return next();
  } catch (err) {
    return next(err);
  }
};

export const requireAuth = [authenticateJWT, attachCurrentUser];

export const requireRole = (...allowedRoles) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: "You do not have permission to perform this action.",
      });
    }

    return next();
  };
};

export const requirePremiumVendor = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({
      success: false,
      message: "Authentication required.",
    });
  }

  if (req.user.role !== "vendor") {
    return res.status(403).json({
      success: false,
      message: "Only vendor accounts can perform this action.",
    });
  }

  if (!req.user.premium) {
    return res.status(403).json({
      success: false,
      code: "PREMIUM_REQUIRED",
      message:
        "Vendor Premium is required to create menu items. Please upgrade once to unlock product creation.",
    });
  }

  return next();
};
