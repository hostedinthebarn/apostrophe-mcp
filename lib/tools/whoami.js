// Says who Claude is acting as, and what it is allowed to do. No content is
// read or changed, so it is the first thing to try after connecting.
module.exports = {
  name: 'whoami',
  title: 'Who am I acting as?',
  description: 'Shows the signed-in person this connection acts as, and what it may do. '
    + 'Claude can only save drafts: publishing and deleting are refused by the site.',
  inputSchema: {},
  async handler(req, _input, { user }) {
    return {
      id: user._id,
      username: user.username,
      title: user.title,
      role: user.role,
      actingRole: req.user.role,
      mode: req.mode,
      locale: req.locale,
      draftsOnly: true
    };
  }
};
