// services/pricing.js
// Looks up the REAL package price from the packages your site currently shows
// (the same list /admin edits), so a user can't fake a price from the browser.
// `listPackages()` is supplied by server.js and returns [{ name, price, voucher }].
function resolvePackage({ packageName, clientPrice }, listPackages) {
  const name = String(packageName || '').trim();
  if (!name) return null;
  if (typeof listPackages !== 'function') throw new TypeError('listPackages must be a function');
  const packages = listPackages();
  if (!Array.isArray(packages)) throw new TypeError('listPackages must return an array');
  const matches = packages.filter((p) => p && String(p.name || '').trim() === name && Number.isFinite(Number(p.price)) && Number(p.price) > 0);
  if (!matches.length) return null;
  const cp = Number(clientPrice);
  if (Number.isFinite(cp) && cp > 0) {
    // Same name can exist in two products: use the one with the price the customer saw.
    const exact = matches.find((p) => Number(p.price) === cp);
    return exact ? { name: exact.name, price: Number(exact.price), voucher: !!exact.voucher } : null; // price changed → ask to refresh
  }
  return { name: matches[0].name, price: Number(matches[0].price), voucher: !!matches[0].voucher };
}

module.exports = { resolvePackage };
