const { resolve } = require('../config');
const bulletin = require('./bulletin');
const events = require('./events');
const pages = require('./pages');
const images = require('./images');

// The content tools, for the piece types and pages the site has. A group whose
// type isn't registered, or that the site set to `false`, adds nothing.
function contentTools(mcp, userConfig, deps) {
  const { apos } = mcp;
  const config = resolve(userConfig);
  const has = group => config[group] !== false && apos.doc.managers[config[group].type];
  return [
    ...(has('bulletin') ? bulletin(mcp, config) : []),
    ...(has('events') ? events(apos, config) : []),
    ...(config.pages !== false ? pages(apos, config) : []),
    ...(has('images') ? images(mcp, config, deps) : [])
  ];
}

module.exports = { contentTools };
