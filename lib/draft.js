const { Refusal } = require('./refusal');

// The one place tools write content. Two rules, both from the SW-131 spike:
//
// 1. Never hand Apostrophe a document the model supplied. A draft-mode `req`
//    can `update()` a `:published` document if given one, because `can()`
//    looks at `req.mode`, not at the document. So a tool names a document by
//    `aposDocId` and we load the draft ourselves.
// 2. Only the fields the tool allows are copied, so `_publish`, `aposMode`,
//    `_id` and the like in the input are never read.
async function loadDraft(req, manager, aposDocId) {
  if (typeof aposDocId !== 'string' || !aposDocId) {
    throw new Refusal('A document id is needed.');
  }
  const doc = await manager.find(req, { aposDocId }).toObject();
  if (!doc) {
    throw new Refusal('No such draft.');
  }
  return doc;
}

function pick(input, allowed) {
  const out = {};
  for (const key of allowed) {
    if (Object.hasOwn(input, key)) {
      out[key] = input[key];
    }
  }
  return out;
}

// Insert a new draft, or update the draft named by `aposDocId`.
// `req` must be the capped req from `cappedReq`.
async function saveDraft(req, manager, { aposDocId, fields, allowed }) {
  const values = pick(fields, allowed);
  if (aposDocId) {
    const doc = await loadDraft(req, manager, aposDocId);
    return manager.update(req, { ...doc, ...values });
  }
  return manager.insert(req, { ...manager.newInstance(), ...values });
}

module.exports = { loadDraft, saveDraft, pick };
