// Where the screens find the PayDuo backend.
// On the Fly.io site or your own laptop the backend is the same site, so this stays empty.
// On Vercel (screens only) it points to the Fly.io app. Change the address if your Fly app has another name.
window.PAYDUO_API = /(\.fly\.dev|localhost|127\.0\.0\.1)$/.test(location.hostname) ? '' : 'https://payduo-helen.fly.dev';
