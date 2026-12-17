// Makes the narrator voice for the demo video with Microsoft's free natural voices (Nigerian English).
//   npm i msedge-tts
//   node voiceover.js
// Saves vo/ezinne/01.mp3 ... and vo/abeo/01.mp3 ... (a female and a male voice, so you can pick).
const { MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts');
const fs = require('fs');
const path = require('path');

const LINES = [
  ['01', 'Every day, someone gets scammed. A buyer pays, and the seller disappears. A seller delivers, and the buyer takes the money back.'],
  ['02', 'Pay first, or ship first. Someone always takes the risk.'],
  ['03', 'PayDuo fixes this. The money waits in the middle, locked on Fiber Network, until the deal is done.'],
  ['04', 'Tolu makes dresses in Lagos. Ada is buying one from London. They both open PayDuo.'],
  ['05', 'Tolu sets the deal: the price, a forty percent deposit, and the rules. He gets a payment link to send to Ada.'],
  ['06', 'Ada sees everything before she pays. Who the seller is, how the money moves, and what happens if something goes wrong. She agrees to the terms.'],
  ['07', 'She pays the deposit. It goes to Tolu straight away, so he can start sewing.'],
  ['08', 'When the dress is ready, Tolu asks for the balance.'],
  ['09', 'Ada pays it, and it is locked on Fiber. The money has left Ada, and Tolu can see it is real. But nobody can take it yet.'],
  ['10', 'Tolu ships the dress, and adds the tracking number.'],
  ['11', 'The dress arrives. Ada releases the payment, and Tolu is paid in about a second.'],
  ['12', 'If Tolu never shipped, Ada would get her money back automatically. If there is a problem, the money stays locked until a reviewer decides.'],
  ['13', 'Every step is sealed on the deal record. And anyone can check the real Fiber payments on our live proof page.'],
  ['14', 'The Fiber payments are real, on the CKB testnet. Bank transfers are simulated for now, until we have a licensed partner.'],
  ['15', 'PayDuo. Protect the buyer. Protect the seller.'],
  ['16', 'Here is how it works. Ada pays into a Fiber hold invoice. The money leaves her wallet, and Tolu can see it is there. But it only opens when the deal is done. If not, it goes back to Ada.'],
  ['17', 'The key to that lock is split three ways. Ada, Tolu, and PayDuo each hold a piece. Any two can open it. PayDuo alone can only ever refund.'],
  ['18', 'Let us see it live, on the real app.'],
];
const ALL = { ezinne: 'en-NG-EzinneNeural', abeo: 'en-NG-AbeoNeural' };
const pick = process.argv[2];
const VOICES = pick ? { [pick]: ALL[pick] } : ALL;

(async () => {
  for (const [name, voice] of Object.entries(VOICES)) {
    const dir = path.resolve('vo', name);
    fs.mkdirSync(dir, { recursive: true });
    for (const [id, text] of LINES) {
      const tmp = path.join(dir, 'tmp-' + id);
      fs.mkdirSync(tmp, { recursive: true });
      const tts = new MsEdgeTTS();
      await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3);
      const { audioFilePath } = await tts.toFile(tmp, text, { rate: '-4%' });
      fs.renameSync(audioFilePath, path.join(dir, id + '.mp3'));
      fs.rmSync(tmp, { recursive: true, force: true });
      tts.close();
      console.log(name, id, 'done');
    }
  }
  console.log('Done. Voice files are in the vo folder.');
})().catch((e) => { console.error('Stopped:', e.message || e); process.exit(1); });
