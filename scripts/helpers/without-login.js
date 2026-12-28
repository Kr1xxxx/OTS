// Turns the company login off in a copy of the built app, for the checks that need the page behind it. The app hands its
// server a fixed set of variables, so the copy has to bring this one along itself, in both of its backends. node-runtime
// stays as it is: an update takes it over from the running app only while its digest is the known one.
const fs = require('node:fs');
const path = require('node:path');

function withoutLogin(app) {
  const resources = path.join(app, 'Contents', 'Resources');
  const server = path.join(resources, 'server.js');
  fs.writeFileSync(server, `process.env.TRADE_LOGIN_REQUIRED = '0';\n${fs.readFileSync(server, 'utf8')}`);
  const rust = path.join(resources, 'ots-server');
  if (!fs.existsSync(rust)) return;   // a release from before the Rust backend
  fs.renameSync(rust, `${rust}-itself`);
  fs.writeFileSync(rust, '#!/bin/sh\nTRADE_LOGIN_REQUIRED=0 exec "$0-itself" "$@"\n', { mode:0o755 });
}

module.exports = { withoutLogin };
