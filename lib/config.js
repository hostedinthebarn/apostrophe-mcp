// What the content tools may touch, and the defaults for the first site that
// uses this package (church-system). Everything here can be replaced from the
// module's `content` option; nothing else in the package names a piece type,
// a field or a page.
//
// A field is described by a short word:
//   'text' (one line), 'longtext' (plain text with blank lines between
//   paragraphs), 'date' (YYYY-MM-DD), 'time', 'boolean', 'url', 'richtext'
//   (an area of rich-text widgets, pages only), a list of allowed words
//   (a select), or { array: { subfield: word, ... }, max } for an array field.
//
// Defaults are kept out of the module's own `options` on purpose: Apostrophe
// deep-merges options, so a site could never remove a default field. Here a
// site's `fields` replaces the default `fields`, and `false` switches a tool
// group off.
const MEGABYTE = 1024 * 1024;

const DEFAULTS = {
  // IANA zone used to work out "today" and "this Sunday". Unset: the server's.
  timeZone: null,
  // Longest plain-text value a tool will write or read back.
  maxTextLength: 10000,
  bulletin: {
    type: 'bulletin',
    dateField: 'weekOf',
    // Only the typed boxes. The status, the sign-off and the event ticks are
    // not here, so Claude can never sign a bulletin off.
    fields: {
      prayerRequests: 'longtext',
      continuePraying: 'longtext',
      shutIns: 'longtext',
      military: 'longtext',
      devotional: 'longtext',
      announcements: 'longtext',
      figuresDate: 'date',
      figures: 'longtext'
    },
    // An edit takes a signed-off bulletin back to draft, as the office's own
    // save does.
    resetOnEdit: { status: 'draft', overflowOverride: false }
  },
  events: {
    type: '@apostrophecms/event',
    // The date an occurrence is listed and found by.
    dateField: 'startDate',
    fields: {
      title: 'text',
      description: 'longtext',
      startDate: 'date',
      allDay: 'boolean',
      startTime: 'time',
      endTime: 'time',
      place: 'text',
      status: [ 'scheduled', 'changed', 'cancelled' ],
      publicEvent: 'boolean',
      regularService: 'boolean',
      announceFrom: 'date',
      notifyFacebook: 'boolean'
    },
    // Set on every new event; a new event is always a single one.
    createDefaults: { dateType: 'single' }
  },
  pages: {
    home: {
      type: '@apostrophecms/home-page',
      fields: {
        heroTitle: 'text',
        heroButtonLabel: 'text',
        intro: 'longtext',
        missionCards: { array: { title: 'text', text: 'longtext' }, max: 8 },
        latestTitle: 'text',
        latestUrl: 'url',
        latestBlurb: 'longtext',
        latestQuote: 'longtext'
      }
    }
  },
  images: {
    type: '@apostrophecms/image',
    maxBytes: 5 * MEGABYTE,
    // Fetching a picture from a web address is off until a site names the
    // hosts it trusts.
    allowUrls: false,
    allowedHosts: [],
    fetchTimeoutMs: 10000
  }
};

function resolve(user = {}) {
  const config = { ...DEFAULTS, ...user };
  for (const key of [ 'bulletin', 'events', 'images' ]) {
    if (user[key] !== false) {
      config[key] = { ...DEFAULTS[key], ...user[key] };
    }
  }
  if (user.pages !== false) {
    config.pages = Object.fromEntries(Object.entries(user.pages ?? DEFAULTS.pages)
      .map(([ key, page ]) => [ key, { ...page } ]));
  }
  return config;
}

module.exports = { DEFAULTS, resolve, MEGABYTE };
