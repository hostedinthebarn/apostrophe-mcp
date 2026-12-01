// Adds a picture to the media library, as the signed-in person. The kind of file
// is decided from the bytes, never from the name or the type the sender claims,
// and only the formats below are accepted (no SVG: it can carry scripts).
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { z } = require('zod');
const { saveDraft } = require('../draft');
const { Refusal } = require('../refusal');
const { guarded } = require('../safe');
const { fetchImage } = require('../fetch-image');
const { cleanText } = require('../text');

const SIGNATURES = [
  { extension: 'png', test: bytes => bytes.subarray(0, 8).equals(Buffer.from([ 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A ])) },
  { extension: 'jpg', test: bytes => bytes.subarray(0, 3).equals(Buffer.from([ 0xFF, 0xD8, 0xFF ])) },
  { extension: 'gif', test: bytes => [ 'GIF87a', 'GIF89a' ].includes(bytes.subarray(0, 6).toString('latin1')) },
  {
    extension: 'webp',
    test: bytes => bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP'
  }
];

const IMAGE_NOTE = 'Added to the media library. Nothing on the site changes until a person uses it on a page or event and publishes that.';

function sniff(bytes) {
  return SIGNATURES.find(signature => signature.test(bytes))?.extension;
}

module.exports = function imageTools(mcp, config, deps) {
  const { apos } = mcp;
  const settings = config.images;
  const manager = apos.doc.managers[settings.type];
  // A little over 4/3 of the cap, which is what base64 of a full-size file takes.
  const maxBase64 = Math.ceil(settings.maxBytes * 4 / 3) + 8;
  const urlWords = settings.allowUrls
    ? ' Or give `url`, an https address on one of this site\'s allowed hosts.'
    : '';

  async function bytesFrom(input) {
    const sources = [ input.dataBase64, input.url ].filter(source => source !== undefined);
    if (sources.length !== 1) {
      throw new Refusal(`Give exactly one of dataBase64${settings.allowUrls ? ' or url' : ''}.`);
    }
    if (input.url !== undefined) {
      if (!settings.allowUrls) {
        throw new Refusal('This site does not fetch pictures from web addresses. Send the picture as dataBase64.');
      }
      return fetchImage(input.url, settings, deps);
    }
    if (!/^[A-Za-z0-9+/=\s]*$/.test(input.dataBase64)) {
      throw new Refusal('dataBase64 is not valid base64.');
    }
    return Buffer.from(input.dataBase64, 'base64');
  }

  return [ {
    name: 'image_upload',
    title: 'Add a picture to the media library',
    description: 'Adds a picture (PNG, JPEG, GIF or WebP) to the media library and returns its id. Send it as '
      + `\`dataBase64\` (up to ${Math.floor(settings.maxBytes / 1024 / 1024)} MB).${urlWords} Give it a short \`title\` and a `
      + '`altText` describing the picture for people who cannot see it. A picture in the library shows nowhere on the '
      + 'site until a person puts it on a page or event and publishes that, so this changes nothing visible.',
    inputSchema: {
      title: z.string().min(1).max(200).transform(cleanText),
      altText: z.string().max(500).transform(cleanText).optional(),
      dataBase64: z.string().max(maxBase64).optional(),
      url: z.string().max(2000).optional()
    },
    readOnly: false,
    handler: guarded(async (_capped, input, ctx) => {
      // The media library keeps no separate draft and published copies for a
      // person, so this runs as their real role. Checked first so a refused
      // picture leaves no orphan attachment behind.
      const req = mcp.actingReq(ctx.user);
      if (!apos.permission.can(req, 'create', settings.type)) {
        throw new Refusal('This account cannot add pictures to the media library.');
      }
      const bytes = await bytesFrom(input);
      if (!bytes.length || bytes.length > settings.maxBytes) {
        throw new Refusal(bytes.length ? 'That picture is bigger than this site allows.' : 'The picture is empty.');
      }
      const extension = sniff(bytes);
      if (!extension) {
        throw new Refusal('Only PNG, JPEG, GIF and WebP pictures are accepted.');
      }
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'apos-mcp-'));
      let attachment;
      try {
        const file = path.join(directory, `picture.${extension}`);
        await fs.writeFile(file, bytes);
        attachment = await apos.attachment.insert(req, { name: `picture.${extension}`, path: file });
      } finally {
        await fs.rm(directory, { recursive: true, force: true });
      }
      const doc = await saveDraft(req, manager, {
        fields: { title: input.title, alt: input.altText ?? '', attachment },
        allowed: [ 'title', 'alt', 'attachment' ]
      });
      ctx.audit({
        docId: doc.aposDocId, docType: settings.type, bytes: bytes.length, source: input.url ? 'url' : 'upload'
      });
      return {
        aposDocId: doc.aposDocId, title: doc.title, bytes: bytes.length, note: IMAGE_NOTE
      };
    })
  } ];
};
