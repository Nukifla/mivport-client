// Drives the client in Chromium against a running API (localhost:8080)
// and client (localhost:8090). Creates a user and test data; screenshots go to e2e/out.
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';

const errors = [];
const browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
// MapLibre logs a failed tile as an error object, whose text is just its minified class name: add the stack.
page.on('console', async m => {
  if (m.type() !== 'error') return;
  const i = errors.push(m.text()) - 1;
  const detail = await m.args()[0]?.evaluate(v => v?.message ? `${v.message} ${v.url ?? ''}` : null).catch(() => null);
  if (detail) errors[i] += ': ' + detail;
});
page.on('pageerror', e => errors.push(String(e)));

const step = async (name, fn) => {
  try { await fn(); console.log('ok   ', name); }
  catch (e) { console.log('FAIL ', name, '-', e.message.split('\n')[0]); await page.screenshot({ path: `/out/fail-${name.replace(/\W+/g, '-')}.png` }); }
};
// The open place's attrs, from the API.
const placeAttrs = () => page.evaluate(async () => {
  const id = decodeURIComponent(location.hash.replace('#place=', ''));
  return (await (await fetch(`http://localhost:8080/v1/places/${id}`, { cache: 'no-cache' })).json()).feature.properties.attrs ?? {};
});
// The open place's photos, newest first, from the API.
const placePhotos = () => page.evaluate(async () => {
  const id = decodeURIComponent(location.hash.replace(/.*place=/, '').replace(/&.*/, ''));
  return (await (await fetch(`http://localhost:8080/v1/places/${id}/photos`, { cache: 'no-cache' })).json()).photos;
});
const toastText = async () => (await page.locator('#toast').textContent()) ?? '';
// Places this run creates, deleted again at the end.
const created = [];
const openId = () => page.evaluate(() => decodeURIComponent(location.hash.replace(/.*place=/, '').replace(/&.*/, '')));

// ?nosw: no service worker, so every run sees the files as they are.
await page.goto('http://localhost:8090/?nosw');
await step('map loads places (zoomed out)', async () => {
  await page.waitForFunction(() => /\d+\+? places/.test(document.querySelector('#status').textContent), null, { timeout: 15000 });
  console.log('      status:', await page.locator('#status').textContent());
});
await page.screenshot({ path: '/out/1-overview.png' });

await step('zoom in to Aarhus shows services', async () => {
  await page.evaluate(() => window.__map.jumpTo({ center: [10.215, 56.155], zoom: 12 }));
  await page.click('.maplibregl-ctrl-zoom-in');
  await page.waitForFunction(() => window.__map.getZoom() > 12.9 && !window.__map.isMoving(), null, { timeout: 5000 });
  await page.waitForFunction(() => /[\d,]+\+? places? in view$/.test(document.querySelector('#status').textContent), null, { timeout: 10000 });
  console.log('      status:', await page.locator('#status').textContent());
});

await step('panning draws from the index, not /v1/places', async () => {
  await page.waitForFunction(() => window.__search.status().state === 'ready', null, { timeout: 30000 });
  const bbox = [];
  const onReq = r => { if (/\/v1\/places\?/.test(r.url())) bbox.push(r.url()); };
  page.on('request', onReq);
  for (const [lng, lat, z] of [[10.6, 56.0, 12], [11.0, 55.5, 8], [12.57, 55.68, 13], [10.215, 56.155, 12]]) {
    await page.evaluate(v => window.__map.jumpTo({ center: [v[0], v[1]], zoom: v[2] }), [lng, lat, z]);
    await page.waitForTimeout(400);
    await page.waitForFunction(() => /[\d,]+\+? places? in view/.test(document.querySelector('#status').textContent), null, { timeout: 5000 });
  }
  page.off('request', onReq);
  if (bbox.length) throw new Error(`${bbox.length} /v1/places requests: ${bbox[0]}`);
  const n = await page.evaluate(() => window.__map.queryRenderedFeatures({ layers: window.__placeLayers }).length);
  if (!n) throw new Error('no markers drawn');
  console.log('      status:', await page.locator('#status').textContent(), '|', n, 'markers drawn');
});

await step('hover and click a marker opens its place', async () => {
  // A rendered marker's screen point, so the real mouse can hover and click it.
  const pt = await page.evaluate(() => {
    const m = window.__map;
    const f = m.queryRenderedFeatures({ layers: window.__placeLayers })
      .find(f => { const p = m.project(f.geometry.coordinates); return p.x > 100 && p.x < 900 && p.y > 150 && p.y < 700; });
    if (!f) return null;
    const p = m.project(f.geometry.coordinates);
    return { x: p.x, y: p.y, name: f.properties.name };
  });
  if (!pt) throw new Error('no marker on screen');
  const box = await page.locator('#map').boundingBox();
  await page.mouse.move(box.x + pt.x, box.y + pt.y);
  await page.waitForSelector('.poi-tip', { timeout: 3000 });
  await page.mouse.click(box.x + pt.x, box.y + pt.y);
  await page.waitForSelector('#panel-body .place-head h2', { timeout: 10000 });
  console.log('      opened:', await page.locator('#panel-body h2').first().textContent());
  await page.click('#panel-close');
});

await step('search finds a place far off-screen (whole database)', async () => {
  // The map is on Aarhus; Marstrand (Sweden) is 200 km away and not loaded.
  const t0 = Date.now();
  await page.click('#search');
  await page.fill('#search', 'marstrands hamn');
  await page.waitForSelector('.search-results li[role=option]:has-text("Marstrands hamn")', { timeout: 30000 });
  const st = await page.evaluate(() => window.__search.status());
  if (st.state !== 'ready') throw new Error('index not ready: ' + st.state);
  const onScreen = await page.evaluate(() => window.__map.queryRenderedFeatures().some(f => f.properties?.name === 'Marstrands hamn'));
  if (onScreen) throw new Error('Marstrands hamn is on screen');
  const keys = await page.evaluate(() => {
    const c = window.__map.getCenter(), t = [];
    for (const q of ['m', 'ma', 'mar', 'mars', 'marst', 'aero', 'arhus', 'fuel', 'havn', 'lystbadehavn']) {
      const a = performance.now(); window.__search.find(q, c); t.push(performance.now() - a);
    }
    return t.sort((a, b) => a - b);
  });
  const est = await page.evaluate(() => navigator.storage?.estimate?.().then(e => e.usage).catch(() => null));
  console.log(`      index: ${st.places} places, first results after ${Date.now() - t0} ms,`,
    `download+parse ${st.timings.download?.ms} ms of ${st.timings.download?.bytes} bytes, sync ${JSON.stringify(st.timings.sync)},`,
    `stored ~${est} bytes, find() median ${keys[keys.length >> 1].toFixed(2)} ms max ${keys.at(-1).toFixed(2)} ms`);
  if (keys.at(-1) > 16) throw new Error('a keystroke took over 16 ms');
  // Folding: "aero" finds Ærø, "arhus" finds Aarhus.
  for (const [q, want] of [['aero', /Ærø/], ['arhus', /Aarhus/]]) {
    const names = await page.evaluate(q => window.__search.find(q, window.__map.getCenter()).map(h => h.name), q);
    if (!names.some(n => want.test(n ?? ''))) throw new Error(`${q}: ${names.slice(0, 5).join(', ')}`);
  }
  await page.fill('#search', 'marstrands hamn');
  await page.waitForSelector('.search-results li[role=option]:has-text("Marstrands hamn")');
  await page.screenshot({ path: '/out/1b-search-far.png' });
  await page.keyboard.press('Enter');
  await page.waitForSelector('#panel-body h2:has-text("Marstrands hamn")', { timeout: 10000 });
  await page.waitForFunction(() => !window.__map.isMoving() && Math.abs(window.__map.getCenter().lat - 57.89) < 0.2, null, { timeout: 10000 });
  await page.click('#panel-close');
  await page.evaluate(() => window.__map.jumpTo({ center: [10.215, 56.155], zoom: 12 }));
  await page.waitForTimeout(800);
});

await step('search a kind: only supermarkets, at every zoom, until the chip is cleared', async () => {
  const SHORE_ZOOM = await page.evaluate(async () => (await import('/map.js')).groupMinZoom('shore'));
  const kindsOnMap = () => page.evaluate(() => [...new Set(window.__map.queryRenderedFeatures({ layers: window.__placeLayers })
    .map(f => f.properties.kind))].sort());
  const onlySupermarkets = () => page.waitForFunction(() => {
    const fs = window.__map.queryRenderedFeatures({ layers: window.__placeLayers });
    return !window.__map.isMoving() && fs.length > 0 && fs.every(f => f.properties.kind === 'supermarket');
  }, null, { timeout: 15000 }).catch(async () => { throw new Error('rendered kinds: ' + (await kindsOnMap()).join(',')); });
  const savedFilter = await page.evaluate(() => localStorage.getItem('mivport.kinds'));
  await page.evaluate(() => window.__map.jumpTo({ center: [10.215, 56.155], zoom: 12 }));
  await page.click('#search');
  await page.fill('#search', 'supermarkets');
  const row = '.search-results li.kind-row button[data-kind=supermarket]';
  await page.waitForSelector(row, { timeout: 10000 });
  const text = await page.locator(row).textContent();
  if (!/Supermarkets/.test(text) || !/[\d,]+ in the database/.test(text)) throw new Error('kind row: ' + text);
  // The kind row is first; the rest is a few places, not every supermarket.
  if (await page.locator('.search-results li[role=option]').first().getAttribute('class') !== 'kind-row') throw new Error('kind row not first');
  if (await page.locator('.search-results li[role=option]').count() > 12) throw new Error('too many rows for a kind word');
  await page.screenshot({ path: '/out/1c-kind-row.png' });
  await page.keyboard.press('Enter');
  await page.waitForSelector('#focus-chip:not([hidden]):has-text("Supermarkets")');
  if (!/kind=supermarket/.test(await page.evaluate(() => location.hash))) throw new Error('no #kind= in the address');
  await onlySupermarkets();
  console.log('      focus:', await page.locator('#status').textContent(), '| zoom', (await page.evaluate(() => window.__map.getZoom())).toFixed(1));
  // Further out than the normal rule loads them.
  await page.evaluate(z => window.__map.jumpTo({ center: [10.6, 56.0], zoom: z }), SHORE_ZOOM - 2);
  await onlySupermarkets();
  await page.screenshot({ path: '/out/1d-kind-focus-zoomed-out.png' });
  // A reload keeps it.
  await page.reload();
  await page.waitForSelector('#focus-chip:not([hidden]):has-text("Supermarkets")', { timeout: 15000 });
  await onlySupermarkets();
  // The chip's × brings back the normal filter (unchanged) and loading.
  await page.click('#focus-chip .focus-x');
  await page.waitForFunction(() => window.__map.queryRenderedFeatures({ layers: window.__placeLayers })
    .some(f => f.properties.kind !== 'supermarket'), null, { timeout: 15000 });
  await page.waitForFunction(() => /\d+\+? places/.test(document.querySelector('#status').textContent), null, { timeout: 10000 });
  if (await page.locator('#focus-chip').isVisible()) throw new Error('chip still shown');
  if (/kind=/.test(await page.evaluate(() => location.hash))) throw new Error('#kind= still in the address');
  if (await page.evaluate(() => localStorage.getItem('mivport.kinds')) !== savedFilter) throw new Error('the saved Kinds filter changed');
  const kinds = await kindsOnMap();
  if (kinds.includes('supermarket')) throw new Error('supermarkets below their zoom after leaving: ' + kinds.join(','));
  await page.evaluate(() => window.__map.jumpTo({ center: [10.215, 56.155], zoom: 12 }));
  await page.waitForTimeout(800);
});

await step('register + log in', async () => {
  await page.click('#user-btn');
  const name = 'e2e' + Date.now().toString(36);
  await page.click('text=Create account');
  await page.fill('input[name=username]', name);
  await page.fill('input[name=email]', name + '@example.org');
  await page.fill('input[name=password]', 'e2e test password');
  await page.screenshot({ path: '/out/8-sign-up.png' });
  await page.click('text=Sign up');
  await page.waitForSelector('text=Check your mail');
  // Without an SMTP server the API writes mail to its log, which `just e2e` follows.
  let link;
  for (let i = 0; i < 50 && !link; i++) {
    const mail = readFileSync('/out/api.log', 'utf8').split('\n').find(l => l.includes(name + '@example.org'));
    link = mail?.match(/http:\/\/localhost:8080\/verify\?token=[\w-]+/)?.[0];
    if (!link) await page.waitForTimeout(100);
  }
  if (!link) throw new Error('no sign-up link in the API log');
  const tab = await browser.newPage();
  await tab.goto(link);
  await tab.fill('input[name=password]', 'e2e test password');
  await tab.click('text=Confirm account');
  await tab.waitForSelector('text=is ready');
  await tab.close();
  await page.click('#panel-body button:has-text("Log in")');
  await page.fill('input[name=password]', 'e2e test password');
  await page.press('input[name=password]', 'Enter');
  await page.waitForFunction(() => /\(contributor\)/.test(document.querySelector('#user-btn').textContent), null, { timeout: 10000 });
});

await step('API key: create, use, revoke', async () => {
  await page.click('#user-btn');
  await page.waitForSelector('text=API keys');
  await page.fill('input[name=client]', 'e2e script');
  await page.click('text=Create API key');
  const key = await page.locator('#panel-body input[readonly]').inputValue();
  if (!key.startsWith('mivport_')) throw new Error('no key shown: ' + key);
  const me = async k => (await fetch('http://localhost:8080/v1/me', { headers: { Authorization: 'Bearer ' + k } })).status;
  if (await me(key) !== 200) throw new Error('new key does not work');
  await page.waitForSelector('text=never expires');
  page.once('dialog', d => d.accept());
  await page.click('.item:has-text("e2e script") >> text=Revoke');
  await page.waitForSelector('text=Key revoked');
  if (await me(key) !== 401) throw new Error('revoked key still works');
  await page.keyboard.press('Escape');
});

await step('add a place', async () => {
  await page.click('#add-btn');
  const box = await page.locator('#map').boundingBox();
  await page.mouse.click(box.x + box.width * (0.2 + Math.random() * 0.6), box.y + box.height * (0.2 + Math.random() * 0.6));
  await page.waitForSelector('text=New place');
  // The form offers only the attributes /v1/attrs allows for the kind
  // (fields of collapsed sections are in the DOM too, so absence is real).
  const pickKind = async kind => {
    await page.click('.kind-btn');
    await page.fill('.kind-search', kind);
    await page.click(`.kind-opt[data-kind=${kind}]`);
  };
  await pickKind('fuel');
  await page.waitForSelector('[data-attr=diesel]');
  if (await page.locator('[data-attr=depth_min_m]').count()) throw new Error('fuel offers depth_min_m');
  // A price per litre only once the fuel is there.
  if (await page.locator('[data-attr=diesel_price]').isVisible()) throw new Error('diesel price shown before diesel');
  await page.click('[data-attr=diesel]');
  await page.waitForSelector('[data-attr=diesel_price]');
  // A currency only once there is a price.
  if (await page.locator('[data-attr=currency]').isVisible()) throw new Error('currency shown before a price');
  await page.fill('input[data-attr=diesel_price]', '18.45');
  await page.waitForSelector('[data-attr=currency] option[value=NOK]', { state: 'attached' });
  if (!await page.locator('[data-attr=currency]').isVisible()) throw new Error('currency not shown with a price');
  await pickKind('anchorage');
  await page.waitForSelector('[data-attr=depth_min_m]');
  if (await page.locator('[data-attr=diesel], [data-attr=phone]').count()) throw new Error('anchorage offers diesel or phone');
  // Description sits right under Name.
  if (!await page.locator('.pf-main textarea[data-attr=description]').count()) throw new Error('description not in the top block');
  // Every detail starts as not known: no fee chosen, payment hidden until Paid.
  const preset = await page.evaluate(() => {
    const f = document.querySelector('.pf');
    return [...f.querySelectorAll('[aria-checked=true], .tchip[data-state=yes], .tchip[data-state=no], [data-attr] input:checked, .rose .sector:not(.unset)')].map(n => n.outerHTML.slice(0, 80))
      .concat([...f.querySelectorAll('[data-attr]')].filter(n => n.matches('input, textarea, select') && n.value).map(n => n.dataset.attr));
  });
  if (preset.length) throw new Error('preselected: ' + preset.join(' | '));
  if (await page.locator('[data-attr=payment]').isVisible()) throw new Error('payment shown before Paid');
  await page.click('[data-attr=fee] button[data-v=true]');
  if (!await page.locator('[data-attr=payment]').isVisible()) throw new Error('payment not shown for Paid');
  await page.click('[data-attr=fee] button[data-v=true]'); // tap again: back to not known
  if (await page.locator('[data-attr=payment]').isVisible()) throw new Error('payment shown after clearing the fee');
  await page.fill('input[name=name]', 'E2E Cove');
  await page.fill('input[data-attr=depth_min_m]', '3');
  await page.fill('input[data-attr=depth_max_m]', '7');
  await page.click('[data-attr=protection] [data-sector=N]');           // good
  for (let i = 0; i < 3; i++) await page.click('[data-attr=protection] [data-sector=SW]'); // poor
  await page.click('[data-attr=bottom] label:has(input[value=sand])');
  await page.click('button:has-text("Create")');
  await page.waitForSelector('h2:has-text("E2E Cove")', { timeout: 10000 });
  created.push(await openId());
  if (!/applied/.test(await toastText())) throw new Error('toast: ' + await toastText());
  // Only what was set is stored: no fee, nothing else the user didn't touch.
  const attrs = await placeAttrs();
  const keys = Object.keys(attrs).sort().join(',');
  if (keys !== 'bottom,depth_max_m,depth_min_m,protection' || attrs.protection?.N !== 'good' || attrs.protection?.SW !== 'poor' || attrs.bottom?.[0] !== 'sand')
    throw new Error('stored attrs: ' + JSON.stringify(attrs));
  // The map is drawn from the index: our write syncs it, and the new marker shows.
  const id = await page.evaluate(() => decodeURIComponent(location.hash.replace('#place=', '')));
  await page.waitForFunction(id => window.__map.querySourceFeatures('places').some(f => f.properties.id === id), id, { timeout: 10000 })
    .catch(() => { throw new Error('new place not on the map'); });
});
await page.screenshot({ path: '/out/2-new-place.png' });

await step('search finds the new place via the change feed', async () => {
  // Off-screen, so only the index (export + /v1/changes) can find it.
  const id = await page.evaluate(() => decodeURIComponent(location.hash.replace('#place=', '')));
  await page.evaluate(() => window.__map.jumpTo({ center: [11.586, 57.888], zoom: 12 }));
  await page.waitForTimeout(800);
  await page.click('#search');
  await page.fill('#search', 'e2e cove');
  await page.waitForSelector(`.search-results li[role=option] button[data-id="${id}"]`, { timeout: 10000 });
  if (await page.evaluate(() => window.__search.status().state) !== 'ready') throw new Error('index not ready');
  await page.screenshot({ path: '/out/2b-search.png' });
  await page.click(`.search-results button[data-id="${id}"]`);
  await page.waitForFunction(id => location.hash === '#place=' + id && !window.__map.isMoving() &&
    Math.abs(window.__map.getCenter().lat - 56.155) < 0.3, id, { timeout: 10000 });
  await page.waitForSelector('#panel-body h2:has-text("E2E Cove")');
});

await step('edit the place', async () => {
  await page.click('button:has-text("Edit")');
  await page.fill('input[name=name]', 'E2E Cove North');
  await page.click('[data-attr=holding] button[data-v=good]');
  await page.click('[data-attr=fee] button[data-v=true]');
  await page.click('[data-attr=payment] label:has(input[value=cash])');
  await page.click('button:has-text("Save")');
  await page.waitForSelector('h2:has-text("E2E Cove North")', { timeout: 10000 });
  await page.waitForSelector('text=rev 2');
  let attrs = await placeAttrs();
  if (attrs.fee !== true || attrs.payment?.[0] !== 'cash' || attrs.holding !== 'good') throw new Error('stored attrs: ' + JSON.stringify(attrs));
  // Back to free: payment goes with it, the rest stays.
  await page.click('button:has-text("Edit")');
  await page.click('[data-attr=fee] button[data-v=false]');
  if (await page.locator('[data-attr=payment]').isVisible()) throw new Error('payment still shown for a free place');
  await page.click('button:has-text("Save")');
  await page.waitForSelector('text=rev 3', { timeout: 10000 });
  attrs = await placeAttrs();
  if (attrs.fee !== false || 'payment' in attrs || attrs.holding !== 'good' || attrs.depth_min_m !== 3) throw new Error('stored attrs: ' + JSON.stringify(attrs));
});

await step('review', async () => {
  await page.click('summary:has-text("Write a review")');
  await page.click('.rating label[for=star4]');
  await page.fill('textarea[name=body]', 'Good holding in sand');
  const d = new Date(), today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  if (await page.inputValue('input[name=visited_on]') !== today) throw new Error('visited on is not today');
  await page.click('details:has(textarea[name=body]) button:has-text("Upload")');
  await page.waitForSelector('text=Good holding in sand', { timeout: 10000 });
});

await step('photo upload', async () => {
  await page.click('summary:has-text("Add a photo")');
  // 1x1 PNG
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  await page.setInputFiles('input[type=file]', { name: 'p.png', mimeType: 'image/png', buffer: png });
  await page.fill('input[name=caption]', 'Test photo');
  // The browser makes the two JPEGs (photo.js) and says what it will send.
  await page.waitForFunction(() => /1×1 px/.test(document.querySelector('details[open] form .small-print')?.textContent), null, { timeout: 5000 });
  await page.click('details:has(input[type=file]) button:has-text("Upload")');
  await page.waitForSelector('.photos img', { timeout: 10000 });
  const ok = await page.locator('.photos img').evaluate(img => new Promise(r => img.complete ? r(img.naturalWidth > 0) : (img.onload = () => r(true), img.onerror = () => r(false))));
  if (!ok) throw new Error('thumbnail did not load');
});

await step('banner photo', async () => {
  await page.waitForSelector('.place-hero img', { timeout: 10000 });
  // A second photo, drawn in the page so it differs from the first.
  const b64 = await page.evaluate(() => {
    // Larger than the API takes, so the client has to scale it down.
    const c = Object.assign(document.createElement('canvas'), { width: 2400, height: 1350 });
    const g = c.getContext('2d'), grad = g.createLinearGradient(0, 0, 0, 1350);
    grad.addColorStop(0, '#7fb8e6'); grad.addColorStop(.6, '#e8f1f8'); grad.addColorStop(.6, '#2a6f97'); grad.addColorStop(1, '#123d5a');
    g.fillStyle = grad; g.fillRect(0, 0, 2400, 1350);
    return c.toDataURL('image/png').split(',')[1];
  });
  await page.click('summary:has-text("Add a photo")');
  await page.setInputFiles('input[type=file]', { name: 'sea.png', mimeType: 'image/png', buffer: Buffer.from(b64, 'base64') });
  await page.click('details:has(input[type=file]) button:has-text("Upload")');
  await page.waitForFunction(() => document.querySelectorAll('.photos figure').length === 2, null, { timeout: 10000 });
  const sea = (await placePhotos())[0];
  if (sea.width !== 1600 || sea.height !== 900) throw new Error(`view is ${sea.width}x${sea.height}, not 1600x900`);
  const thumbW = await page.evaluate(async u => { const i = new Image(); i.src = u; await i.decode(); return i.naturalWidth; }, 'http://localhost:8080' + sea.urls.thumb);
  if (thumbW !== 320) throw new Error(`thumb is ${thumbW} px wide`);
  // The first uploaded stays the banner until another is picked.
  const first = await page.locator('.photos figure.is-banner img').getAttribute('src');
  const pick = page.locator('.photos figure:not(.is-banner)');
  const second = await pick.locator('img').getAttribute('src');
  if (first.split('/').at(-2) !== (await page.locator('.place-hero img').getAttribute('src')).split('/').at(-2)) throw new Error('banner is not the first photo');
  await pick.hover();
  await pick.locator('button:has-text("Make banner")').click();
  await page.waitForFunction(id => document.querySelector('.place-hero img')?.src.includes(id), second.split('/').at(-2), { timeout: 10000 });
  await page.locator('#panel').screenshot({ path: '/out/3c-banner-pick.png' });
  await page.evaluate(() => { document.querySelector('#panel').scrollTop = 0; });
  await page.locator('#panel').screenshot({ path: '/out/3c-banner.png' });
});

await step('photo viewer: open from the banner, step through, close', async () => {
  await page.locator('.place-hero > a').click();
  await page.waitForSelector('dialog.photo-viewer[open]');
  const count = () => page.locator('.pv-count').textContent();
  if (await count() !== '1 / 2') throw new Error(`banner opened at ${await count()}`);
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(() => { const t = document.querySelector('.pv-track'); return t.scrollLeft === t.scrollWidth - t.clientWidth; });
  await page.screenshot({ path: '/out/3d-photo-viewer.png' });
  await page.locator('.pv-prev').click();
  await page.waitForFunction(() => document.querySelector('.pv-count').textContent === '1 / 2');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('dialog.photo-viewer'));
  if (await page.locator('#panel').isHidden()) throw new Error('Esc closed the panel too');
  // A thumbnail opens at that photo.
  await page.locator('.photos figure:not(.is-banner) a').first().click();
  await page.waitForSelector('dialog.photo-viewer[open]');
  if (await count() !== '2 / 2') throw new Error(`thumbnail opened at ${await count()}`);
  await page.keyboard.press('Escape');
});

await step('photo EXIF: upright, time and position sent; delete for good', async () => {
  // 40x30 JPEG, EXIF orientation 6 (turn right), taken 2026-07-01 14:00 +02:00 at 59.04 N, 18.39 E.
  const jpg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/4QDaRXhpZgAATU0AKgAAAAgAAwESAAMAAAABAAYAAIdpAAQAAAABAAAAMoglAAQAAAABAAAAbAAAAAAAApADAAIAAAAUAAAAUJARAAIAAAAHAAAAZAAAAAAyMDI2OjA3OjAxIDE0OjAwOjAwACswMjowMAAAAAQAAQACAAAAAk4AAAAAAgAFAAAAAwAAAKIAAwACAAAAAkUAAAAABAAFAAAAAwAAALoAAAAAAAAAOwAAAAEAAAACAAAAAQAAABgAAAABAAAAEgAAAAEAAAAXAAAAAQAAABgAAAAB/9sAQwAGBAUGBQQGBgUGBwcGCAoQCgoJCQoUDg8MEBcUGBgXFBYWGh0lHxobIxwWFiAsICMmJykqKRkfLTAtKDAlKCko/9sAQwEHBwcKCAoTCgoTKBoWGigoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgo/8AAEQgAHgAoAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/aAAwDAQACEQMRAD8A5SiiivsD5EKKKKACiiigAooooAKKKKACiiigD//Z', 'base64');
  await page.click('summary:has-text("Add a photo")');
  await page.setInputFiles('input[type=file]', { name: 'exif.jpg', mimeType: 'image/jpeg', buffer: jpg });
  await page.waitForSelector('label.toggle-row:has-text("59.04000, 18.39000")', { timeout: 5000 });
  await page.click('details:has(input[type=file]) button:has-text("Upload")');
  await page.waitForFunction(() => document.querySelectorAll('.photos figure').length === 3, null, { timeout: 10000 });
  const ph = (await placePhotos())[0];
  if (ph.width !== 30 || ph.height !== 40) throw new Error(`not upright: ${ph.width}x${ph.height}`);
  if (ph.taken_at?.slice(0, 19) !== '2026-07-01T12:00:00') throw new Error('taken_at ' + ph.taken_at);
  if (Math.abs(ph.geom?.lat - 59.04) > 1e-4 || Math.abs(ph.geom?.lon - 18.39) > 1e-4) throw new Error('geom ' + JSON.stringify(ph.geom));
  page.once('dialog', d => d.accept());
  await page.locator(`.photos figure:has(img[src*="${ph.id}"]) button[title*="for good"]`).click();
  await page.waitForFunction(() => document.querySelectorAll('.photos figure').length === 2, null, { timeout: 10000 });
  const gone = (await page.request.get('http://localhost:8080' + ph.urls.view)).status();
  if (gone !== 404) throw new Error('deleted photo file still served: ' + gone);
});

await page.screenshot({ path: '/out/3-place-full.png', fullPage: false });
await page.locator('#panel').screenshot({ path: '/out/3b-panel.png' });

await step('history', async () => {
  await page.click('button[title="History"]');
  await page.waitForSelector('text=rev 3');
  await page.click('button:has-text("Back")');
});

await step('open an OSM place and add info', async () => {
  // Click an OSM-only harbour marker on the map. Earlier runs link the nearest
  // ones, so center on the nearest one still unlinked.
  const center = await page.evaluate(async () => {
    const api = 'http://localhost:8080';
    const { kinds } = await (await fetch(`${api}/v1/kinds`)).json();
    const harbourKinds = kinds.filter(k => k.group === 'harbour').map(k => k.name).join(',');
    const fc = await (await fetch(`${api}/v1/places/near?lat=56.155&lon=10.215&radius_m=100000&limit=500&kind=${harbourKinds}`)).json();
    // One with no other harbour within ~400 m, so its icon stands alone.
    const far = (a, b) => Math.hypot((a[0] - b[0]) * Math.cos(a[1] * Math.PI / 180), a[1] - b[1]) * 111000 > 400;
    return fc.features.find(f => f.properties.source === 'osm'
      && fc.features.every(g => g === f || far(f.geometry.coordinates, g.geometry.coordinates)))?.geometry.coordinates;
  });
  if (!center) throw new Error('no OSM-only harbour within 100 km of Aarhus');
  await page.evaluate(c => window.__map.jumpTo({ center: c, zoom: 11.2 }), center);
  await page.waitForTimeout(400);
  await page.waitForFunction(() => /[\d,]+\+? places? in view$/.test(document.querySelector('#status').textContent) && !window.__map.isMoving(), null, { timeout: 10000 });
  await page.waitForTimeout(500);
  const pt = await page.evaluate(() => {
    const m = window.__map, { clientWidth: w, clientHeight: h } = m.getContainer();
    // Skip markers with another harbour icon close by: a click there opens
    // whichever ranks on top (ours), not necessarily the OSM-only one.
    const all = m.queryRenderedFeatures({ layers: window.__placeLayers, filter: ['==', ['get', 'group'], 'harbour'] })
      .map(f => ({ f, p: m.project(f.geometry.coordinates) }));
    const f = all.filter(({ f }) => f.properties.st === 'osm')
      .find(({ f: a, p }) => p.x > 60 && p.x < w - 460 && p.y > 120 && p.y < h - 60
        && !all.some(({ f: b, p: q }) => b.properties.id !== a.properties.id && Math.hypot(p.x - q.x, p.y - q.y) < 30));
    return f && { x: f.p.x, y: f.p.y };
  });
  if (!pt) throw new Error('no OSM-only harbour marker on screen');
  const box = await page.locator('#map').boundingBox();
  await page.mouse.click(box.x + pt.x, box.y + pt.y);
  await page.waitForSelector('text=OSM only', { timeout: 10000 });
  await page.screenshot({ path: '/out/4-osm-place.png' });
  await page.click('button:has-text("Edit")');
  await page.waitForSelector('text=Add info to OSM place');
  // Contact is folded away behind "+ Contact & hours" for a harbour.
  if (!await page.locator('input[data-attr=vhf]').isVisible()) await page.click('.pf-add:has-text("Contact")');
  await page.fill('input[data-attr=vhf]', '12');
  await page.click('button:has-text("Save")');
  await page.waitForSelector('.badge.core', { timeout: 10000 });
  await page.screenshot({ path: '/out/5-osm-linked.png' });
  const name = await page.locator('h2').first().textContent();
  console.log('      linked, name still from OSM:', name, '| hash', await page.evaluate(() => location.hash));
});

await step('fuel price, currency optional', async () => {
  await page.click('#add-btn');
  const box = await page.locator('#map').boundingBox();
  await page.mouse.click(box.x + box.width * (0.2 + Math.random() * 0.4), box.y + box.height * (0.3 + Math.random() * 0.4));
  await page.waitForSelector('text=New place');
  await page.click('.kind-btn');
  await page.fill('.kind-search', 'fuel');
  await page.click('.kind-opt[data-kind=fuel]');
  await page.click('[data-attr=diesel]');
  await page.fill('input[data-attr=diesel_price]', '18.45');
  // A price without a currency is fine (the local one is assumed).
  await page.click('button:has-text("Create")');
  await page.waitForSelector('.pd-prices', { timeout: 10000 });
  created.push(await openId());
  let attrs = await placeAttrs();
  if (Object.keys(attrs).sort().join(',') !== 'diesel,diesel_price' || attrs.diesel_price !== 18.45)
    throw new Error('stored attrs: ' + JSON.stringify(attrs));
  // Adding the currency later.
  await page.click('button:has-text("Edit")');
  await page.selectOption('select[data-attr=currency]', 'NOK');
  await page.click('button:has-text("Save")');
  await page.waitForFunction(() => /NOK/.test(document.querySelector('.pd-prices')?.textContent ?? ''), null, { timeout: 10000 });
  attrs = await placeAttrs();
  if (Object.keys(attrs).sort().join(',') !== 'currency,diesel,diesel_price' || attrs.currency !== 'NOK')
    throw new Error('stored attrs: ' + JSON.stringify(attrs));
});

await step('clean up: delete the places this run created', async () => {
  const left = await page.evaluate(async ids => {
    const api = 'http://localhost:8080', token = localStorage.getItem('mivport.token');
    const bad = [];
    for (const id of ids) {
      const rev = (await (await fetch(`${api}/v1/places/${id}`, { cache: 'no-cache' })).json()).feature.properties.rev;
      const res = await fetch(`${api}/v1/edits`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ client: 'mivport-client-e2e', comment: 'e2e cleanup',
          edits: [{ edit_id: crypto.randomUUID(), made_at: new Date().toISOString(), op: 'delete', place_id: id, base_rev: rev }] }),
      });
      const st = (await (await fetch(`${api}/v1/places/${id}`, { cache: 'no-cache' })).json()).feature?.properties.status;
      if (st !== 'deleted') bad.push(`${id}: ${res.status} ${st}`);
    }
    return bad;
  }, created);
  if (left.length) throw new Error('not deleted: ' + left.join(', '));
  console.log(`      deleted ${created.length} places`);
});

await step('delete the account', async () => {
  await page.click('#user-btn');
  await page.click('text=Delete account…');
  await page.fill('#panel-body input[name=password]', 'not the password');
  await page.click('text=Delete my account');
  await page.waitForSelector('text=wrong password');
  await page.check('input[name=delete-content]');
  await page.screenshot({ path: '/out/9-delete-account.png' });
  await page.fill('#panel-body input[name=password]', 'e2e test password');
  await page.click('text=Delete my account');
  await page.waitForSelector('text=Account deleted');
  if (await page.evaluate(() => localStorage.getItem('mivport.token'))) throw new Error('still logged in');
});

console.log('console errors:', errors.length ? errors : 'none');
await browser.close();
