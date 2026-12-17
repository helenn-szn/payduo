// Make a reviewer account and print its password and PIN once.
// On the server:  sudo docker exec payduo node scripts/add-reviewer.js tunmise "Tunmise Alabi"
const path = require('path');
const { Reviewers } = require('../src/reviewers');

const [username, name] = process.argv.slice(2);
if (!username) {
  console.log('Usage: node scripts/add-reviewer.js <username> "<Full name>"');
  process.exit(1);
}
const dataDir = process.env.PAYDUO_DATA_DIR || path.join(__dirname, '..', 'data');
const r = new Reviewers(path.join(dataDir, 'reviewers.json'), null).add(username, name);
console.log(`Reviewer ${r.username} is ready. Write these down now; they are not shown again.`);
console.log(`  Password: ${r.password}`);
console.log(`  PIN:      ${r.pin}`);
