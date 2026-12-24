import { ObjectId } from "mongodb";

let cachedUserCollectionName = null;

/**
 * Resolves the actual Better Auth user collection name in MongoDB
 * ("user" by default in Better Auth MongoDB Adapter, or "users" if configured plural).
 */
export async function getUserCollectionName(db) {
  if (cachedUserCollectionName) {
    return cachedUserCollectionName;
  }

  try {
    const collections = await db
      .listCollections({}, { nameOnly: true })
      .toArray();
    const names = new Set(collections.map((c) => c.name));
    if (names.has("user")) {
      cachedUserCollectionName = "user";
    } else if (names.has("users")) {
      cachedUserCollectionName = "users";
    } else {
      // Default Better Auth singular collection name
      cachedUserCollectionName = "user";
    }
  } catch {
    cachedUserCollectionName = "user";
  }

  return cachedUserCollectionName;
}

export async function getUserCollection(db) {
  const name = await getUserCollectionName(db);
  return db.collection(name);
}

/**
 * Builds a filter matching Better Auth user documents stored either
 * with `_id: ObjectId(...)`, `_id: string`, or explicit `id: string`.
 */
export function buildUserIdFilter(userId) {
  const idStr = String(userId || "").trim();
  const clauses = [{ id: idStr }, { _id: idStr }];

  if (ObjectId.isValid(idStr) && String(new ObjectId(idStr)) === idStr) {
    clauses.push({ _id: new ObjectId(idStr) });
  }

  return { $or: clauses };
}

export function getNormalizedUserId(userDoc) {
  if (!userDoc) return null;
  if (typeof userDoc.id === "string" && userDoc.id) return userDoc.id;
  if (userDoc._id) return String(userDoc._id);
  return null;
}

/**
 * Strips all sensitive fields before returning user data over HTTP.
 */
export function sanitizeUser(userDoc) {
  if (!userDoc) return null;
  return {
    id: getNormalizedUserId(userDoc),
    name: userDoc.name || "",
    email: userDoc.email || "",
    image: userDoc.image || null,
    role: userDoc.role || "user",
    premium: Boolean(userDoc.premium),
    phone: userDoc.phone || "",
    address: userDoc.address || "",
    shopName: userDoc.shopName || "",
    shopDescription: userDoc.shopDescription || "",
    emailVerified: Boolean(userDoc.emailVerified),
    premiumActivatedAt: userDoc.premiumActivatedAt || null,
    createdAt: userDoc.createdAt || null,
    updatedAt: userDoc.updatedAt || null,
    banned: Boolean(userDoc.banned),
  };
}

export async function findUserById(db, userId) {
  if (!userId) return null;
  const users = await getUserCollection(db);
  return users.findOne(buildUserIdFilter(userId));
}

export async function findUsersByIds(db, userIds) {
  const uniqueIds = Array.from(
    new Set(userIds.filter(Boolean).map((id) => String(id)))
  );
  if (uniqueIds.length === 0) return new Map();

  const objectIds = uniqueIds
    .filter((id) => ObjectId.isValid(id) && String(new ObjectId(id)) === id)
    .map((id) => new ObjectId(id));

  const users = await getUserCollection(db);
  const docs = await users
    .find({
      $or: [
        { id: { $in: uniqueIds } },
        { _id: { $in: uniqueIds } },
        ...(objectIds.length ? [{ _id: { $in: objectIds } }] : []),
      ],
    })
    .toArray();

  const map = new Map();
  for (const doc of docs) {
    const id = getNormalizedUserId(doc);
    if (id) map.set(id, sanitizeUser(doc));
    if (doc._id) map.set(String(doc._id), sanitizeUser(doc));
  }
  return map;
}
