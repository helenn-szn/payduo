// Prints a brand-new CKB private key (used to create a Fiber node's key file).
process.stdout.write(require('../src/ckb-keys').newKey().privHex + '\n');
