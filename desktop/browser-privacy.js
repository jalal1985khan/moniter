'use strict';

// Preserve the actual browser, runtime and platform. Remove only our product token.
function withoutMonitor(agent) {
  return agent.replace(/(^|\s+)v-?32[ -]*monitor(?:-desktop)?\/\S+/gi, '').trim();
}

function configureBrowserPrivacy(app) {
  app.userAgentFallback = withoutMonitor(app.userAgentFallback);
}
module.exports = { configureBrowserPrivacy, withoutMonitor };
