const { handleApi } = require('../lib/router');

module.exports = (req, res) => {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  return handleApi(req, res, urlPath);
};
