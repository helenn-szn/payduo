// Append-only record of sensitive actions (logins, PIN failures, money moving, dispute decisions).
// One JSON line per event in data/audit.log. It never contains passwords, PINs or keys.
const fs = require('fs');

function makeAudit(file) {
  return (event, details = {}) => {
    const line = JSON.stringify({ at: new Date().toISOString(), event, ...details });
    fs.appendFile(file, line + '\n', { mode: 0o600 }, (err) => err && console.error('audit log:', err.message));
  };
}

module.exports = { makeAudit };
