// A fixed-window counter in MongoDB, so every process of a site shares it.
// Returns false once `max` hits are seen for `key` in the current window.
async function ensureIndex(collection) {
  await collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
}

async function allow(collection, bucket, key, { max, windowSeconds }, now = Date.now()) {
  const window = Math.floor(now / (windowSeconds * 1000));
  const doc = await collection.findOneAndUpdate(
    { _id: `${bucket}:${key}:${window}` },
    {
      $inc: { count: 1 },
      $setOnInsert: { expiresAt: new Date((window + 1) * windowSeconds * 1000 + 60 * 1000) }
    },
    { upsert: true, returnDocument: 'after' }
  );
  return doc.count <= max;
}

module.exports = { ensureIndex, allow };
