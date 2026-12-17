// Prints the node passwords from Azure Key Vault as shell lines, for deploy/start.sh:
//   eval "$(node scripts/vault-env.js)"
const { loadFromVault } = require('../src/secrets');

loadFromVault()
  .then((used) => {
    if (!used) return;
    for (const k of ['HUB_PASSWORD', 'TOLU_PASSWORD']) {
      if (process.env[k]) console.log(`export ${k}='${process.env[k].replace(/'/g, "'\\''")}'`);
    }
  })
  .catch((err) => {
    console.error(`Key Vault: ${err.message}`);
    process.exit(1);
  });
