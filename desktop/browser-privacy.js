'use strict';

// A neutral product token, with no app, runtime, platform or version identifiers.
// Set the fallback before any renderer or persistent partition is initialized.
function configureBrowserPrivacy(app) {
  const agent = 'Browser';
  app.userAgentFallback = agent;
  app.on('session-created', session => {
    session.setUserAgent(agent);
    session.webRequest.onBeforeSendHeaders((details, done) => {
      const headers = details.requestHeaders;
      for (const key of Object.keys(headers)) {
        if (/^sec-ch-ua(?:-|$)/i.test(key)) delete headers[key];
        if (/^user-agent$/i.test(key)) headers[key] = agent;
      }
      done({requestHeaders:headers});
    });
  });
}
module.exports = { configureBrowserPrivacy };
