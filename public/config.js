// Where the screens find the PayDuo back end.
// Served from the PayDuo server itself (Azure, laptop): same address, so ''.
// Served from Vercel: point at the Azure server.
window.PAYDUO_API = /\.vercel\.app$/.test(location.hostname)
  ? 'https://payduo-app.southafricanorth.cloudapp.azure.com'
  : '';
