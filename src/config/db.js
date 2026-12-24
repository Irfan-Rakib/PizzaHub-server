import { MongoClient } from "mongodb";
import { env } from "./env.js";
import { ensureIndexes } from "../utils/indexes.js";

const globalForMongo = globalThis;

let indexesReadyPromise = null;

function createClient() {
  if (!env.mongodbUri) {
    throw new Error("MONGODB_URI is not configured in PizzaHub Server.");
  }

  return new MongoClient(env.mongodbUri, {
    maxPoolSize: env.isVercel ? 10 : 20,
    minPoolSize: 0,
    maxConnecting: 5,
    maxIdleTimeMS: 60_000,
    waitQueueTimeoutMS: 15_000,
    serverSelectionTimeoutMS: 10_000,
    connectTimeoutMS: 10_000,
  });
}

/**
 * Returns the process-local reusable MongoClient singleton.
 * Never closed after individual requests.
 */
export async function connectToMongoDB() {
  if (!globalForMongo.__pizzahubServerMongoClient) {
    globalForMongo.__pizzahubServerMongoClient = createClient();
  }

  const client = globalForMongo.__pizzahubServerMongoClient;

  if (!globalForMongo.__pizzahubServerMongoPromise) {
    const pendingPromise = client.connect().catch((err) => {
      // Reset ONLY if this failed attempt is still the active cached promise.
      if (globalForMongo.__pizzahubServerMongoPromise === pendingPromise) {
        globalForMongo.__pizzahubServerMongoPromise = null;
      }
      if (globalForMongo.__pizzahubServerMongoClient === client) {
        globalForMongo.__pizzahubServerMongoClient = null;
      }
      throw err;
    });

    globalForMongo.__pizzahubServerMongoPromise = pendingPromise;
  }

  const connectedClient = await globalForMongo.__pizzahubServerMongoPromise;

  if (!indexesReadyPromise) {
    const db = connectedClient.db(env.mongodbDatabase);
    const pendingIndexes = ensureIndexes(db).catch((err) => {
      if (indexesReadyPromise === pendingIndexes) {
        indexesReadyPromise = null;
      }
      console.error("Failed to ensure MongoDB indexes:", err.message);
    });
    indexesReadyPromise = pendingIndexes;
  }

  return connectedClient;
}

export async function getDb() {
  const client = await connectToMongoDB();
  return client.db(env.mongodbDatabase);
}

export async function getClient() {
  return connectToMongoDB();
}

/**
 * Closes the MongoClient ONLY during controlled persistent server shutdown.
 * Never call this inside request handlers or middleware.
 */
export async function closeMongoDB() {
  const client = globalForMongo.__pizzahubServerMongoClient;
  if (!client) return;

  globalForMongo.__pizzahubServerMongoClient = null;
  globalForMongo.__pizzahubServerMongoPromise = null;
  indexesReadyPromise = null;

  try {
    await client.close();
  } catch (err) {
    console.error("Error closing MongoDB client:", err.message);
  }
}
