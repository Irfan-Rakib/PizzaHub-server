import "dotenv/config";

function stripTrailingSlash(url) {
  return typeof url === "string" ? url.trim().replace(/\/+$/, "") : "";
}

function parseOriginList(raw) {
  if (!raw) return [];
  return raw
    .split(",")
    .map((item) => stripTrailingSlash(item))
    .map((item) => {
      if (!item) return "";
      if (/^https?:\/\//i.test(item)) return item;
      return `http://${item}`;
    })
    .filter(Boolean);
}

const nodeEnv = process.env.NODE_ENV || "development";
const isProd = nodeEnv === "production";
const port = Number(process.env.PORT) || 8000;

const frontendUrls = Array.from(
  new Set([
    ...parseOriginList(process.env.FRONTEND_URL),
    ...parseOriginList(process.env.CLIENT_URL),
    ...(!isProd ? ["http://localhost:3000", "http://127.0.0.1:3000"] : []),
  ])
);

const primaryFrontendUrl = frontendUrls[0] || "http://localhost:3000";
const publicApiUrl = stripTrailingSlash(
  process.env.PUBLIC_API_URL ||
    process.env.BACKEND_URL ||
    (!isProd ? `http://localhost:${port}` : "")
);

const authIssuer = stripTrailingSlash(
  process.env.AUTH_ISSUER || primaryFrontendUrl
);

// Matches Next.js jwt() audience default (backend URL in dev, explicit AUTH_AUDIENCE in prod).
const authAudience = stripTrailingSlash(
  process.env.AUTH_AUDIENCE ||
    process.env.BACKEND_URL ||
    (!isProd ? `http://localhost:${port}` : primaryFrontendUrl)
);

const authJwksUrl = stripTrailingSlash(
  process.env.AUTH_JWKS_URL || `${authIssuer}/api/auth/jwks`
);

const authJwtAlgorithm = (process.env.AUTH_JWT_ALGORITHM || "EdDSA").trim();

function resolveMongoDatabaseName(uri) {
  if (process.env.MONGODB_DATABASE?.trim()) {
    return process.env.MONGODB_DATABASE.trim();
  }
  if (uri) {
    try {
      const parsed = new URL(uri);
      const dbFromPath = parsed.pathname.replace(/^\//, "").split("?")[0].trim();
      if (dbFromPath) return dbFromPath;
    } catch {
      // Fallback below
    }
  }
  return "PizzaHub";
}

const mongodbUri = process.env.MONGODB_URI || "";

export const env = {
  nodeEnv,
  isProd,
  port,
  isVercel: Boolean(process.env.VERCEL),
  mongodbUri,
  mongodbDatabase: resolveMongoDatabaseName(mongodbUri),
  frontendUrls,
  primaryFrontendUrl,
  publicApiUrl,
  authIssuer,
  authAudience,
  authJwksUrl,
  authJwtAlgorithm,
  stripeSecretKey: (process.env.STRIPE_SECRET_KEY || "").trim(),
  stripePriceId: (process.env.STRIPE_PRICE_ID || "").trim(),
  imgbbApiKey: (
    process.env.IMGBB_API_KEY ||
    process.env.Imagebb_API_KEY ||
    ""
  ).trim(),
};

export function logMissingConfigWarnings() {
  const missing = [];
  if (!env.mongodbUri) missing.push("MONGODB_URI");
  if (!env.stripeSecretKey) missing.push("STRIPE_SECRET_KEY");
  if (!env.stripePriceId) missing.push("STRIPE_PRICE_ID");
  if (!env.imgbbApiKey) missing.push("IMGBB_API_KEY");
  if (env.isProd && !process.env.AUTH_ISSUER) missing.push("AUTH_ISSUER");
  if (env.isProd && !process.env.AUTH_AUDIENCE) missing.push("AUTH_AUDIENCE");
  if (env.isProd && !process.env.AUTH_JWKS_URL) missing.push("AUTH_JWKS_URL");
  if (missing.length > 0) {
    console.warn(
      `[Config Warning] Missing environment variables: ${missing.join(", ")}`
    );
  }
}
