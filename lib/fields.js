// Turns a field description (see config.js) into a zod type for a tool's input,
// and says which fields a document type really has, so a site without a
// "place" field simply doesn't get one.
const { z } = require('zod');
const { cleanText } = require('./text');

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^(\d{1,2}):(\d{2})(:\d{2})?( ?[AaPp][Mm])?$/;

function validDate(value) {
  const parsed = new Date(`${value}T12:00:00Z`);
  return DATE.test(value) && !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
}

function validTime(value) {
  const match = TIME.exec(value);
  if (!match) {
    return false;
  }
  const limit = match[4] ? 12 : 23;
  return Number(match[1]) <= limit && Number(match[2]) <= 59 && !(match[4] && Number(match[1]) === 0);
}

function kindOf(word) {
  if (Array.isArray(word)) {
    return 'select';
  }
  return typeof word === 'string' ? word : 'array';
}

function build(word, { maxTextLength }) {
  switch (kindOf(word)) {
    case 'text':
      return z.string().max(200).transform(cleanText);
    case 'longtext':
    case 'richtext':
      return z.string().max(maxTextLength).transform(cleanText);
    case 'date':
      return z.string().refine(validDate, 'Use a real date as YYYY-MM-DD.');
    case 'time':
      return z.string().refine(validTime, 'Use a time such as 09:30 or 9:30 AM.');
    case 'boolean':
      return z.boolean();
    case 'url':
      return z.union([ z.literal(''), z.url({ protocol: /^https?$/ }).max(2000) ]);
    case 'select':
      return z.enum(word);
    case 'array':
      return z.array(z.object(shape(word.array, { maxTextLength }))).max(word.max ?? 20);
    default:
      throw new RangeError(`Unknown field type "${word}"`);
  }
}

// A zod raw shape for { name: word }, every field optional.
function shape(fields, options) {
  return Object.fromEntries(Object.entries(fields).map(([ name, word ]) => [
    name, build(word, options).optional()
  ]));
}

// The schema's field names, so a description can be cut to what exists.
function schemaNames(manager) {
  return new Set(manager.schema.map(field => field.name));
}

function onlyKnown(fields, manager) {
  const known = schemaNames(manager);
  return Object.fromEntries(Object.entries(fields).filter(([ name ]) => known.has(name)));
}

module.exports = { shape, build, kindOf, onlyKnown, schemaNames, validDate, validTime };
