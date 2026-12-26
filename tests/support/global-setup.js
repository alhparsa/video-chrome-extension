const { main } = require('./make-media');

// Media fixtures are generated on first run (see make-media.js).
module.exports = async () => {
  await main();
};
