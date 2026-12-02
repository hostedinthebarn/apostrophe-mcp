const { Refusal } = require('./refusal');

// Apostrophe says "invalid" or "notfound" when a type's own rules say no (a
// bulletin must be for a Sunday, there is already one for that week). Those are
// the site refusing, so the model is told why; anything else stays an error.
function asRefusal(error) {
  if (error?.name === 'invalid' || error?.name === 'notfound') {
    const message = error.data?.message || error.message || 'The site did not accept that.';
    return new Refusal(String(message).slice(0, 300));
  }
  return error;
}

// Wraps a tool handler so site rules surface as refusals.
function guarded(handler) {
  return async (...args) => {
    try {
      return await handler(...args);
    } catch (error) {
      throw asRefusal(error);
    }
  };
}

const DRAFT_NOTE = 'Saved as a draft only. A person must open the site and publish it.';

module.exports = { asRefusal, guarded, DRAFT_NOTE };
