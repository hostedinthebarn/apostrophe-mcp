// An error a tool throws to say "no, and that is by design". The call is
// answered with an error result and written to the audit log as `refused`.
class Refusal extends Error {
  constructor(message) {
    super(message);
    this.name = 'Refusal';
  }
}

// Apostrophe's own refusal (a `forbidden` error) counts as a refusal too:
// that is the contributor cap doing its job.
function isRefusal(error) {
  return error instanceof Refusal || error?.name === 'forbidden';
}

module.exports = { Refusal, isRefusal };
