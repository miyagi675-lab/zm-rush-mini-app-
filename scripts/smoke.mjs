import assert from 'node:assert/strict';
import {createReadStream} from 'node:fs';
import {stat} from 'node:fs/promises';
import {createServer} from 'node:http';
import {extname, resolve, relative, isAbsolute} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {playerModels} from '../catalog.js';

const require = createRequire(import.meta.url);
const {chromium} = process.env.MINI_APP_PLAYWRIGHT_PATH
  ? require(process.env.MINI_APP_PLAYWRIGHT_PATH)
  : require('playwright-core');
const site = process.env.MINI_APP_SITE_ROOT
  ? resolve(process.env.MINI_APP_SITE_ROOT)
  : fileURLToPath(new URL('../', import.meta.url));
const mount = '/zm-rush-mini-app-/';
const contentTypes = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.webp', 'image/webp'],
]);

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (!url.pathname.startsWith(mount)) throw Error('Outside mount');
    const path = resolve(site, decodeURIComponent(url.pathname.slice(mount.length)) || 'index.html');
    const localPath = relative(site, path);
    if (localPath.startsWith('..') || isAbsolute(localPath)) throw Error('Outside site');
    const file = await stat(path);
    if (!file.isFile()) throw Error('Not a file');
    response.writeHead(200, {
      'Content-Type': contentTypes.get(extname(path)) || 'application/octet-stream',
      'Content-Length': file.size,
    });
    createReadStream(path).pipe(response);
  } catch {
    response.writeHead(404).end();
  }
});

await new Promise((done, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', done);
});
const origin = 'http://127.0.0.1:' + server.address().port;
const models = '#model-items .model-pick';
const pause = '#snapshot';
const defaultModel = /\/assets\/(?:(?:web-v2|player-motion-v1|player-fast-v1)\/)?gign\.mdl(?:\.gz)?(?:\?|$)/;
const motionOnly = process.argv.includes('--motion-only');
const weaponFitOnly = process.argv.includes('--weapon-fit-only');
const telegramOnly = process.argv.includes('--telegram-only');
const hiddenWeaponsOnly = process.argv.includes('--hidden-weapons-only');
const motionWidth = Number(process.argv.find(arg => arg.startsWith('--motion-width='))?.split('=')[1]);
let browser;

async function newPage(width, height, {enableWeapons = true} = {}) {
  const context = await browser.newContext({viewport: {width, height}});
  // Keep the test offline apart from the local site. Receipt of a Telegram URL
  // is sufficient, so the test never contacts the seller or opens an app.
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === origin) {
      // Keep testing the dormant catalog without enabling it on the deployed site.
      if (enableWeapons && url.pathname === mount && route.request().isNavigationRequest()) {
        return route.fetch().then(async response => route.fulfill({
          response, body: (await response.text()).replace('data-weapons-enabled="false"', 'data-weapons-enabled="true"'),
        }));
      }
      return route.continue();
    }
    if (url.href === 'https://telegram.org/js/telegram-web-app.js') {
      return route.fulfill({
        contentType: 'text/javascript',
        body: 'window.Telegram={WebApp:{ready(){},expand(){},isVersionAtLeast(){return true},'
          + 'disableVerticalSwipes(){window.swipesDisabled=true},setHeaderColor(){},'
          + 'setBackgroundColor(){},openTelegramLink(url){window.purchaseUrl=url}}};',
      });
    }
    return route.abort();
  });
  const page = await context.newPage();
  await page.addInitScript(() => {
    window.studioDraws = 0;
    window.studioRenderFrames = 0;
    window.studioPoseWrites = 0;
    window.studioInvalidFloats = false;
    window.studioTrackedPose = null;
    window.studioPoseLastUpload = null;
    window.studioMotionGeneration = 0;
    window.studioMotionChangedAt = performance.now();
    window.studioPoseUploadHistory = [];
    document.addEventListener('change', event => {
      if (event.target?.id !== 'motion') return;
      window.studioMotionGeneration++;
      window.studioDrawsAtMotionChange = window.studioDraws;
      window.studioMotionChangedAt = performance.now();
      window.studioPoseLastUpload = null;
      window.studioPoseUploadHistory = [];
    }, true);
    const clear = WebGL2RenderingContext.prototype.clear;
    WebGL2RenderingContext.prototype.clear = function (...args) {
      if (this.canvas.parentElement?.id === 'viewport') window.studioRenderFrames++;
      return clear.apply(this, args);
    };
    for (const method of ['drawArrays', 'drawElements']) {
      const draw = WebGL2RenderingContext.prototype[method];
      WebGL2RenderingContext.prototype[method] = function (...args) {
        if (this.canvas.parentElement?.id === 'viewport') window.studioDraws++;
        return draw.apply(this, args);
      };
    }
    for (const method of ['bufferData', 'bufferSubData']) {
      const upload = WebGL2RenderingContext.prototype[method];
      WebGL2RenderingContext.prototype[method] = function (...args) {
        const data = args[method === 'bufferData' ? 1 : 2];
        if (this.canvas.parentElement?.id === 'viewport' && data instanceof Float32Array) {
          window.studioPoseWrites++;
          for (const value of data) if (!Number.isFinite(value)) window.studioInvalidFloats = true;
          // Dynamic uploads come from the displayed player mesh. Retain one
          // actual GPU source array to observe pose changes without app state.
          if (method === 'bufferSubData' && !window.studioTrackedPose) window.studioTrackedPose = data;
          if (data === window.studioTrackedPose) {
            window.studioPoseLastUpload = performance.now();
            window.studioPoseUploadHistory.push({at: window.studioPoseLastUpload, frames: window.studioRenderFrames,
              generation: window.studioMotionGeneration});
            if (window.studioPoseUploadHistory.length > 2048) window.studioPoseUploadHistory.shift();
          }
        }
        return upload.apply(this, args);
      };
    }
  });
  const errors = [];
  const requestFailures = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('requestfailed', request => {
    requestFailures.push(request.url() + ': ' + request.failure()?.errorText);
  });
  page.on('response', response => {
    if (!response.ok()) requestFailures.push(response.url() + ': HTTP ' + response.status());
  });
  return {page, errors, requestFailures, context};
}

async function waitForRetry(page, errors, requestFailures) {
  const retry = page.locator('#retry-model');
  try {
    await retry.waitFor({state: 'visible'});
  } catch (error) {
    const loading = await page.locator('#loading-message').textContent({timeout: 1000}).catch(() => null);
    throw new Error('Retry button did not appear. ' + JSON.stringify({loading, errors, requestFailures}), {cause:error});
  }
  return retry;
}

async function loadOk(page) {
  await page.locator('#loading').waitFor({state: 'hidden'});
  await page.waitForFunction(selector => !document.querySelector(selector).disabled, pause);
  assert.equal(await page.locator('#viewport canvas').count(), 1);
}

async function assertCompactPreview(page) {
  assert.equal(await page.locator('main > .workspace:first-child').count(), 1);
  assert.equal(await page.locator('#open-models, #player-model').count(), 0);
  const gap = await page.evaluate(() => document.querySelector('.studio').getBoundingClientRect().top
    - document.querySelector('header').getBoundingClientRect().bottom);
  assert(gap >= 0 && gap <= 16, 'Live Preview must begin just below the header');
}

async function waitForStudioDraw(page) {
  const previous = await page.evaluate(() => window.studioDraws);
  await page.waitForFunction(draws => window.studioDraws > draws, previous);
}

async function assertOffscreenStudio(page) {
  await waitForStudioDraw(page);
  await page.setViewportSize({width: 1280, height: 180});
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.waitForFunction(() => document.getElementById('viewport').getBoundingClientRect().bottom <= 0);
  const drawsWhileHidden = await page.evaluate(async () => {
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    // Allow the observer to process the scroll before measuring subsequent frames.
    await frame();
    await frame();
    const before = window.studioDraws;
    for (let index = 0; index < 8; index++) await frame();
    return window.studioDraws - before;
  });
  assert.equal(drawsWhileHidden, 0, 'An offscreen studio must stop drawing');

  const beforeSnapshot = await page.evaluate(() => window.studioDraws);
  await page.locator('#snapshot').click();
  assert(await page.evaluate(() => document.getElementById('viewport').getBoundingClientRect().bottom <= 0));
  assert.match(await page.locator('#photo').getAttribute('src'), /^data:image\/png;base64,/);
  assert(await page.evaluate(before => window.studioDraws > before, beforeSnapshot));
  await page.locator('#close-photo').click();

  await page.setViewportSize({width: 1280, height: 800});
  await page.evaluate(() => window.scrollTo(0, 0));
  await waitForStudioDraw(page);
}

async function assertPurchase(page, expectedName, expectedPrice) {
  await page.waitForFunction(name => document.querySelector('#purchase-name').textContent === name, expectedName);
  const price = (await page.locator('#purchase-price').textContent()).replace(/\s+/g, ' ').trim();
  assert.match(price, expectedPrice);
}

async function assertCartCount(page, count) {
  const labels = page.locator('#cart-open-top [data-cart-count], #cart-open-bottom [data-cart-count]');
  assert.equal(await labels.count(), 2);
  assert.deepEqual((await labels.allTextContents()).map(text => text.trim()), [String(count), String(count)]);
}

async function addToCart(page, count) {
  const add = page.locator('#cart-add');
  await add.click();
  await assertCartCount(page, count);
  assert.equal(await add.isEnabled(), false, 'An item can only be added once');
  assert.equal(await page.locator('#cart-dialog').isVisible(), false, 'Adding an item should keep the player in the fitting room');
  assert.equal(await page.evaluate(() => window.purchaseUrl), undefined, 'Adding an item must not open Telegram');
}

async function assertCardCartButton(card, name, added) {
  const button = card.locator('.card-cart-button');
  assert(await button.isEnabled());
  assert.equal(await button.getAttribute('aria-pressed'), String(added));
  assert.equal(await button.getAttribute('aria-label'), (added ? 'Убрать из корзины: ' : 'Добавить в корзину: ') + name);
  return button;
}

async function assertDesktopCartButton(page, tab, cardSelector) {
  await page.locator(tab).click();
  const card = page.locator(cardSelector).first();
  const button = card.locator('.card-cart-button');
  await button.waitFor({state: 'visible'});
  const fits = await button.evaluate(element => {
    const buttonRect = element.getBoundingClientRect();
    const cardRect = element.closest('article').getBoundingClientRect();
    return buttonRect.bottom <= cardRect.bottom && buttonRect.right <= cardRect.right;
  });
  assert(fits, 'The cart button must fit fully inside the desktop card: ' + cardSelector);
  const pick = card.locator('.model-pick, .item-pick');
  const initialSelection = await pick.getAttribute('aria-pressed');
  await button.click();
  await assertCartCount(page, 1);
  assert.equal(await button.getAttribute('aria-pressed'), 'true');
  await button.click();
  await assertCartCount(page, 0);
  assert.equal(await button.getAttribute('aria-pressed'), 'false');
  assert.equal(await pick.getAttribute('aria-pressed'), initialSelection);
}

async function addFromCard(page, card, name, count) {
  const pick = card.locator('.model-pick, .item-pick');
  assert.equal(await pick.getAttribute('aria-pressed'), 'false', 'The tested product must start unequipped');
  const button = await assertCardCartButton(card, name, false);
  const receivesPointer = await button.evaluate(async element => {
    // On mobile, a control in the viewport can sit behind the sticky preview
    // or the floating scroll-to-top button. Scroll between those controls.
    const before = element.getBoundingClientRect();
    window.scrollBy({top: before.top + before.height / 2 - innerHeight * .72, behavior: 'instant'});
    await new Promise(resolve => requestAnimationFrame(resolve));
    const {left, top, width, height} = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(left + width / 2, top + height / 2));
  });
  assert(receivesPointer, 'The cart button for ' + name + ' must be reachable below the preview');
  await button.click();
  await assertCardCartButton(card, name, true);
  await assertCartCount(page, count);
  assert.equal(await pick.getAttribute('aria-pressed'), 'false', 'Adding a product directly must leave it unequipped');
  assert.equal(await page.locator('#cart-dialog').isVisible(), false);
  assert.equal(await page.evaluate(() => window.purchaseUrl), undefined);
}

async function openCart(page, opener) {
  await page.locator(opener).click();
  const cart = page.locator('#cart-dialog');
  await cart.waitFor({state: 'visible'});
  return cart;
}

async function assertCartTotal(cart, bucket, expected) {
  const text = (await cart.locator('[data-cart-total="' + bucket + '"]').innerText()).replace(/\s+/g, ' ').trim();
  assert.match(text, expected);
}

async function assertCheckout(page, names, excluded = []) {
  const checkout = page.locator('#cart-checkout');
  const href = new URL(await checkout.getAttribute('href'));
  assert.equal(href.origin, 'https://t.me');
  assert.equal(href.pathname.toLowerCase(), '/name_f1');
  const draft = href.searchParams.get('text');
  assert(draft, 'Checkout must prefill one Telegram message');
  for (const name of names) assert(draft.includes(name), 'Checkout draft omitted ' + name);
  for (const name of excluded) assert(!draft.includes(name), 'Checkout draft still lists ' + name);
  await checkout.click();
  assert.equal(await page.evaluate(() => window.purchaseUrl), href.href);
}

async function assertMotionActions(page) {
  const motion = page.locator('#motion');
  const pauseMotion = page.locator('#pause');
  const replay = page.locator('#replay-motion');
  assert.equal(await motion.locator('option').count(), 17);
  assert.equal(await motion.locator('option[value="flinch"], option[value="head_flinch"]').count(), 0);
  assert.equal(await motion.locator('option:disabled').count(), 0, 'CT must offer every catalog action');
  assert.equal(await motion.locator('optgroup').count(), 3);

  const showStudio = async (playing = true) => {
    await page.evaluate(() => window.scrollTo({top: 0, behavior: 'instant'}));
    if (playing) await waitForStudioDraw(page);
  };
  const select = async id => {
    await motion.selectOption(id);
    // The settings follow the long catalog on phones. Bring the preview back
    // onscreen so its intentional offscreen rendering pause does not hide bugs.
    await showStudio();
  };
  const assertPoseStopped = async () => {
    const changes = await page.evaluate(async () => {
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      await frame();
      await frame();
      const before = window.studioPoseWrites;
      const drawsBefore = window.studioDraws;
      for (let i = 0; i < 8; i++) await frame();
      return {writes:window.studioPoseWrites - before,draws:window.studioDraws - drawsBefore};
    });
    assert.deepEqual(changes,{writes:0,draws:0},'An unchanged paused or ended preview must stop uploading and drawing');
  };
  const ended = async () => {
    await page.waitForFunction(() => document.getElementById('pause').textContent === 'Повторить', null, {timeout: 15000});
    assert.equal(await pauseMotion.getAttribute('aria-pressed'), 'true');
    await assertPoseStopped();
  };
  const observeGeometry = milliseconds => page.evaluate(async milliseconds => {
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const signature = () => {
      const data = window.studioTrackedPose;
      if (!data) return null;
      let hash = 2166136261;
      const stride = Math.max(1, Math.floor(data.length / 128));
      for (let i = 0; i < data.length; i += stride) hash = Math.imul(hash ^ Math.round(data[i] * 10000), 16777619);
      return hash >>> 0;
    };
    const started = performance.now();
    const changes = [{at: 0, signature: signature()}];
    const scope = {generation: window.studioMotionGeneration, changedAt: window.studioMotionChangedAt,
      motion: document.getElementById('motion').value, started, lastUploadAtStart: window.studioPoseLastUpload};
    while (performance.now() - started < milliseconds) {
      await frame();
      const next = signature();
      if (next !== changes.at(-1).signature) changes.push({at: performance.now() - started, signature: next});
    }
    const uploads = window.studioPoseUploadHistory.filter(event => event.generation === scope.generation);
    const restarts = [];
    for (let i = 1; i < uploads.length; i++) {
      const previous = uploads[i - 1], current = uploads[i];
      // A genuine end hold keeps drawing the studio without uploading a pose.
      // Exclude shader stalls/offscreen gaps where rendering also stopped.
      if (current.at >= started && current.at - previous.at > 500 && current.frames - previous.frames >= 3) restarts.push(current.at - started);
    }
    return {changes, restarts, scope, uploads: uploads.map(event => ({at: event.at - started, frames: event.frames}))};
  }, milliseconds);
  const assertRepeating = async action => {
    await select(action);
    const observed = await observeGeometry(7900);
    const {changes, restarts} = observed;
    const diagnostic = () => JSON.stringify({scope: observed.scope, restarts, changes, uploads: observed.uploads});
    assert(changes[0].signature !== null, 'The rendered mesh must be available for ' + action);
    assert(restarts.length >= 2, action + ' must restart after two genuine end-of-clip holds: ' + diagnostic());
    assert(changes.some(change => change.at >= restarts[0] && change.at < restarts[1]), action + ' must visibly move during its repeated performance');
    // The first observation can begin part-way into an action; compare actual
    // restart edges only, never that partial initial interval.
    for (let i = 1; i < restarts.length; i++) {
      const interval = restarts[i] - restarts[i - 1];
      assert(interval >= 3000 && interval <= 4100, action + ' repeat interval must remain about 3.5 seconds: ' + interval + ' ' + diagnostic());
    }
    assert.equal(await pauseMotion.getAttribute('aria-pressed'), 'false');
    assert.equal(await pauseMotion.textContent(), 'Пауза');
  };

  await page.locator('#speed').selectOption('1.5');
  await select('crouch_idle');
  const beforePause = await page.evaluate(() => window.studioPoseWrites);
  await page.waitForFunction(before => window.studioPoseWrites > before, beforePause);
  await pauseMotion.click();
  assert.equal(await pauseMotion.getAttribute('aria-pressed'), 'true');
  await showStudio(false);
  await assertPoseStopped();
  await pauseMotion.click();
  assert.equal(await pauseMotion.getAttribute('aria-pressed'), 'false');
  await showStudio();
  const beforeResume = await page.evaluate(() => window.studioPoseWrites);
  await page.waitForFunction(before => window.studioPoseWrites > before, beforeResume);

  for (const action of ['jump', 'longjump', 'reload', 'shoot']) await assertRepeating(action);

  await pauseMotion.click();
  await showStudio(false);
  const {changes: pausedChanges, restarts: pausedRestarts} = await observeGeometry(3800);
  assert.equal(pausedChanges.length, 1, 'Pause must freeze the repeat countdown across a full interval');
  assert.equal(pausedRestarts.length, 0);
  await assertPoseStopped();
  await replay.click();
  await showStudio();
  assert.equal(await pauseMotion.getAttribute('aria-pressed'), 'false', 'Manual replay must resume a repeating action');
  const {changes: restarted} = await observeGeometry(250);
  assert(restarted.some(item => item.signature !== pausedChanges[0].signature), 'Manual replay must visibly restart the action');

  await select('death1');
  await ended();
  await replay.click();
  await showStudio();
  await ended();
  assert.equal(await page.evaluate(() => window.studioInvalidFloats), false, 'Animation positions and normals must stay finite');

  await page.locator('[data-language="en"]').click();
  await page.waitForFunction(() => document.querySelector('#motion option[value="jump"]').textContent === 'Jump');
  assert.deepEqual(await motion.locator('optgroup').evaluateAll(groups => groups.map(group => group.label)), ['Movement', 'Weapon actions', 'Reactions']);
  assert.equal(await replay.getAttribute('aria-label'), 'Replay animation');
  assert.equal(await pauseMotion.textContent(), 'Replay');
  await select('crouch_idle');
  await page.reload();
  await loadOk(page);
  assert.equal(await motion.inputValue(), 'crouch_idle', 'A newly added action must survive reopening the catalog');
  assert.equal(await page.locator('html').getAttribute('lang'), 'en');
  await page.locator('[data-language="ru"]').click();

  // Keep a requested reload selected when equipping a knife: the app must
  // explain the unavailable action and show a safe fallback, rather than fail.
  await select('reload');
  await page.locator('#tab-weapons').click();
  await page.locator('#weapon-filters [data-category="knife"]').click();
  await page.locator('[data-weapon-id="butterfly-knife-doppler-sapphire"] .item-pick').click();
  await loadOk(page);
  assert.equal(await motion.inputValue(), 'reload');
  assert.equal(await motion.locator('option[value="reload"]').isDisabled(), true);
  assert.equal(await pauseMotion.isDisabled(), true);
  assert.equal(await page.locator('#motion-status').isVisible(), true);
  assert.match(await page.locator('#motion-status').textContent(), /Для ножа перезарядка недоступна/);
  await select('shoot');
  assert.equal(await page.locator('#motion-status').isVisible(), false);
  await assertRepeating('shoot');
  assert.equal(await page.evaluate(() => window.studioInvalidFloats), false);
}

async function assertWeaponFitting() {
  const ids = ['m4a4-howl-60106', 'm4a4-howl', 'm4a4-marble-fade', 'karambit-autotronic',
    'karambit-ruby', 'karambit-ocassion', 'default-knife-marble-fade', 'm9-bayonet-marble-fade'];
  for (const [width, height] of [[320, 568], [390, 844], [640, 360], [1280, 900]]) {
    const {page, context, errors, requestFailures} = await newPage(width, height);
    try {
      await page.goto(origin + mount + '?tab=weapons');
      await loadOk(page);
      for (const id of ids) {
        const card = page.locator('[data-weapon-id="' + id + '"] .item-pick');
        await page.locator('#weapon-search').fill(id);
        const drawsBefore = await page.evaluate(() => window.studioDraws);
        await card.click();
        await loadOk(page);
        assert.equal(await card.getAttribute('aria-pressed'), 'true', 'Cannot equip ' + id);
        await page.locator('#viewport').scrollIntoViewIfNeeded();
        await page.waitForFunction(count => window.studioDraws > count, drawsBefore);
      }
      assert.equal(await page.evaluate(() => window.studioInvalidFloats), false);
      assert.deepEqual(errors, []);
      assert.deepEqual(requestFailures, []);
    } finally { await context.close(); }
  }
}

async function assertMotionPages() {
  const widths = motionWidth > 0 ? [motionWidth] : [1280, 390];
  for (const width of widths) {
    const {page, context, errors, requestFailures} = await newPage(width, 844);
    try {
      await page.addInitScript(removed => {
        if (localStorage.getItem('zm-rush-motion') === null) localStorage.setItem('zm-rush-motion', JSON.stringify(removed));
      }, width === 1280 ? 'flinch' : 'head_flinch');
      await page.goto(origin + mount);
      await loadOk(page);
      assert.equal(await page.locator('#motion').inputValue(), 'run', 'A saved removed reaction must safely fall back to running');
      await assertMotionActions(page);
      assert.deepEqual(errors, []);
      assert.deepEqual(requestFailures, []);
    } finally { await context.close(); }
  }
}

// A slow third-party script must never hold up the local catalog. Keep its
// response pending until the player has actually searched and built a cart.
async function assertCatalogWithoutTelegram(page, manualLanguage = true) {
  await page.goto(origin + mount, {waitUntil: 'domcontentloaded', timeout: 10000});
  await loadOk(page);
  assert.equal(await page.evaluate(() => window.Telegram), undefined);
  await page.locator('#search').fill('Bunny');
  assert.deepEqual(await page.locator('#items article').evaluateAll(cards => cards.map(card => card.dataset.id)), ['bunny', 'hants_07_bunny']);
  await addFromCard(page, page.locator('[data-id="bunny"]'), 'Заяц', 1);
  await page.locator('#tab-models').click();
  await page.locator('#model-search').fill('Dobby');
  assert.equal(await page.locator('#model-items article').count(), 1);
  await addFromCard(page, page.locator('[data-model-id="dobby"]'), 'Добби', 2);
  if (manualLanguage) await page.locator('[data-language="en"]').click();
  const cart = await openCart(page, '#cart-open-top');
  assert.equal(await cart.locator('[data-cart-item]').count(), 2);
  await assertCartTotal(cart, 'USD:month', manualLanguage ? /\$35\s*\/\s*month/ : /\$35\s*\/\s*месяц/);
  const href = new URL(await page.locator('#cart-checkout').getAttribute('href'));
  assert.match(href.searchParams.get('text'), manualLanguage ? /^Hello!/ : /^Здравствуйте!/);
  assert.equal(await page.evaluate(() => window.purchaseUrl), undefined);
  await page.keyboard.press('Escape');
}

const lateTelegramSdk = `(() => {
  const calls = {};
  const events = {};
  const called = name => calls[name] = (calls[name] || 0) + 1;
  window.telegramSmoke = {calls, events, emit(name) {
    for (const handler of [...(events[name] || [])]) handler();
  }};
  window.Telegram = {WebApp: {
    initData: 'late-smoke-init-data', platform: 'tdesktop',
    ready() {called('ready')}, expand() {called('expand')},
    isVersionAtLeast() {return true},
    disableVerticalSwipes() {called('swipes')},
    setHeaderColor() {called('header')}, setBackgroundColor() {called('background')},
    onEvent(name, handler) {(events[name] ||= []).push(handler)},
    HapticFeedback: {selectionChanged() {called('haptic')}},
    openTelegramLink(url) {window.purchaseUrl = url; called('openTelegramLink')},
  }};
})();`;

async function assertCostumeFitting() {
  const {page, context, errors} = await newPage(390, 844);
  const selected = () => page.locator('#items .selected').evaluateAll(cards => cards.map(card => card.dataset.id).sort());
  async function pick(id) {
    await page.locator('[data-id="' + id + '"] .item-pick').click();
    await loadOk(page);
  }
  try {
    await page.goto(origin + mount);
    await loadOk(page);
    const squirrel = ['squirrel_back','squirrel_face','squirrel_head','squirrel_pelvis'];
    for (const part of squirrel) await pick(part);
    assert.deepEqual(await selected(), squirrel);
    assert.equal(await page.locator('#selected-name').textContent(), 'Костюм белки · 4/4');
    await page.locator('#save').click();
    await pick('squirrel_face');
    assert.deepEqual(await selected(), squirrel.filter(id => id !== 'squirrel_face'));
    await page.locator('#slot-b').click();
    await loadOk(page);
    assert.deepEqual(await selected(), []);
    await pick('pumpkin_back');
    await pick('pumpkin_head');
    await page.locator('#tab-models').click();
    await page.locator('#model-search').fill('Dobby');
    await page.locator('[data-model-id="dobby"] .model-pick').click();
    await loadOk(page);
    await page.locator('#tab-hats').click();
    assert.deepEqual(await selected(), ['pumpkin_back','pumpkin_head']);
    await pick('pumpkin_back');
    assert.deepEqual(await selected(), ['pumpkin_head']);
    await page.locator('#slot-a').click();
    await loadOk(page);
    assert.deepEqual(await selected(), squirrel.filter(id => id !== 'squirrel_face'));
    await page.locator('#remove').click();
    await loadOk(page);
    await page.locator('#restore-look').click();
    await page.waitForFunction(() => document.querySelector('#selected-name').textContent === 'Костюм белки · 4/4');
    await loadOk(page);
    assert.deepEqual(await selected(), squirrel);
    await pick('bunny');
    assert.deepEqual(await selected(), ['bunny']);
    const costumes = [
      ['Полярный костюм', ['polarbear_head','polarbear_back']],
      ['Костюм лучника', ['provoke_head','provoke_pelvis','provoke_back']],
      ['Костюм снеговика', ['snow_head','snow_back']],
    ];
    for (const [name, parts] of costumes) {
      for (const [index, part] of parts.entries()) {
        await pick(part);
        assert.deepEqual(await selected(), parts.slice(0, index + 1).sort());
      }
      assert.equal(await page.locator('#selected-name').textContent(), name + ' · ' + parts.length + '/' + parts.length);
      await pick(parts.at(-1));
      assert.deepEqual(await selected(), parts.slice(0, -1).sort());
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
}

async function assertTelegramBoot() {
  const sdkUrl = 'https://telegram.org/js/telegram-web-app.js';
  for (const width of [1280, 390]) {
    const {page, context, errors, requestFailures} = await newPage(width, 844);
    const manualLanguage = width === 390;
    let release;
    const pendingSdk = new Promise(resolve => {release = resolve;});
    let botLanguage = 'es';
    let languageRequests = 0;
    try {
      await page.route(sdkUrl, async route => {
        await pendingSdk;
        if (!page.isClosed()) await route.fulfill({contentType: 'text/javascript', body: lateTelegramSdk});
      });
      await page.route('https://zmrush-ze-shop.miyagi675.workers.dev/catalog-language', route => {
        languageRequests++;
        assert.equal(route.request().method(), 'POST');
        assert.deepEqual(route.request().postDataJSON(), {initData: 'late-smoke-init-data'});
        return route.fulfill({contentType: 'application/json', body: JSON.stringify({language: botLanguage})});
      });
      await assertCatalogWithoutTelegram(page, manualLanguage);
      assert.equal(languageRequests, 0, 'Standalone browsing must not request Telegram language without initData');
      const initialLanguageResponse = manualLanguage ? null
        : page.waitForResponse(response => response.url().endsWith('/catalog-language'));
      release();
      await page.waitForFunction(() => window.telegramSmoke?.calls.ready === 1);
      await page.waitForFunction(() => window.telegramSmoke?.events.activated?.length === 1);
      if (initialLanguageResponse) {
        await (await initialLanguageResponse).finished();
        await page.waitForFunction(() => localStorage.getItem('zm-rush-checkout-language') === 'es');
      }
      assert.equal(languageRequests, manualLanguage ? 0 : 1);
      assert.equal(await page.evaluate(() => localStorage.getItem('zm-rush-checkout-language')), manualLanguage ? 'en' : 'es');
      assert.equal(await page.locator('html').getAttribute('lang'), manualLanguage ? 'en' : 'ru');
      await page.evaluate(() => {
        const script = [...document.scripts].find(script => script.src === 'https://telegram.org/js/telegram-web-app.js');
        script.dispatchEvent(new Event('load'));
        script.dispatchEvent(new Event('load'));
      });
      assert.deepEqual(await page.evaluate(() => window.telegramSmoke.calls), {
        ready: 1, expand: 1, swipes: 1, header: 1, background: 1,
      });
      assert.equal(await page.evaluate(() => window.telegramSmoke.events.activated.length), 1);
      assert.equal(languageRequests, manualLanguage ? 0 : 1, 'Repeated SDK notifications must not repeat initialization or language sync');
      botLanguage = 'fr';
      await page.evaluate(() => window.telegramSmoke.emit('activated'));
      await page.waitForFunction(() => localStorage.getItem('zm-rush-checkout-language') === 'fr');
      assert.equal(languageRequests, manualLanguage ? 1 : 2, 'Telegram activation must keep language synchronization working after late SDK load');
      const cart = await openCart(page, '#cart-open-top');
      assert.equal(await cart.locator('[data-cart-item]').count(), 2, 'Late SDK must preserve the standalone cart');
      const checkout = new URL(await page.locator('#cart-checkout').getAttribute('href'));
      assert.match(checkout.searchParams.get('text'), /^Bonjour !/);
      await page.locator('#cart-checkout').click();
      assert.equal(await page.evaluate(() => window.purchaseUrl), checkout.href);
      assert.equal(await page.evaluate(() => window.telegramSmoke.calls.openTelegramLink), 1);
      await page.keyboard.press('Escape');
      await page.locator('#tab-hats').click();
      await page.locator('[data-id="bunny"] .item-pick').click();
      await assertPurchase(page, manualLanguage ? 'Bunny' : 'Заяц', /\$5\s*\/\s*(month|месяц)/);
      assert.equal(await page.evaluate(() => window.telegramSmoke.calls.haptic), 1, 'Late Telegram SDK must support subsequent fitting feedback');
      assert.deepEqual(errors, []);
      assert.deepEqual(requestFailures, []);
    } finally {
      release();
      await context.close();
    }
  }

  for (const failure of ['blocked', 'http-error']) {
    const {page, context, errors, requestFailures} = await newPage(390, 844);
    try {
      await page.route(sdkUrl, route => failure === 'blocked'
        ? route.abort('blockedbyclient')
        : route.fulfill({status: 503, contentType: 'text/plain', body: 'SDK unavailable'}));
      await assertCatalogWithoutTelegram(page);
      assert(requestFailures.some(failed => failed.startsWith(sdkUrl)), 'The SDK failure must actually be exercised');
      assert.deepEqual(requestFailures.filter(failed => !failed.startsWith(sdkUrl)), []);
      assert.deepEqual(errors, []);
    } finally {await context.close();}
  }
}

async function assertWeaponsHidden() {
  for (const width of [390, 1280]) {
    const {page, context, errors} = await newPage(width, 844, {enableWeapons:false});
    try {
      await page.addInitScript(() => {
        if (sessionStorage.getItem('weapons-hidden-test')) return;
        sessionStorage.setItem('weapons-hidden-test', '1');
        localStorage.setItem('zm-rush-catalog-tab', JSON.stringify('weapons'));
        localStorage.setItem('zm-rush-motion', JSON.stringify('shoot'));
        localStorage.setItem('zm-rush-cart', JSON.stringify([{type:'weapon',id:'ak-47-dollar'}]));
      });
      const weaponRequests = [];
      page.on('request', request => {
        if (/assets\/weapons-|weapon-fit\.js/.test(request.url())) weaponRequests.push(request.url());
      });
      await page.goto(origin + mount + '?tab=weapons');
      await page.locator('#tab-hats[aria-selected="true"]').waitFor();
      assert.equal(await page.locator('#tab-weapons,#weapons-panel').count(), 0);
      assert.equal(await page.locator('#motion option:is([value="aim"],[value="shoot"],[value="reload"])').count(), 0);
      assert.equal(await page.locator('#items article').count(), 115);
      await page.locator('#search').fill('hants_11_items');
      assert.equal(await page.locator('#items article').count(), 12);
      const fly = page.locator('#items article[data-id="hants_02_moucha"]');
      const stormtrooper = page.locator('#items article[data-id="hants_01_clone"]');
      assert.equal(await fly.locator('.catalog-item-price').textContent(), '$6 / месяц');
      assert.equal(await stormtrooper.locator('.catalog-item-price').textContent(), '$5 / месяц');
      await addFromCard(page, fly, 'Муха', 1);
      await addFromCard(page, stormtrooper, 'Штурмовик', 2);
      const cart = await openCart(page, '#cart-open-bottom');
      assert.equal(await cart.locator('[data-cart-item="hat:hants_02_moucha"]').count(), 1);
      assert.equal(await cart.locator('[data-cart-item="hat:hants_01_clone"]').count(), 1);
      assert.equal(await cart.locator('[data-cart-item="hat:hants_11_items"]').count(), 0);
      await assertCartTotal(cart, 'USD:month', /\$11\s*\/\s*месяц/);
      await page.keyboard.press('Escape');
      await page.locator('#search').fill('');
      const removedHatIds = ["n_gaarahead","n_itachihead","n_kakashihead","n_kibahead","n_kisamehead","n_mod_anbu","n_mod_anbu2","n_mod_anbu3","n_mod_anbu4","n_mod_anbu5","n_mod_haku","n_mod_naruto","n_mod_tielk"];
      const visibleHatIds = await page.locator('#items article').evaluateAll(cards => cards.map(card => card.dataset.id));
      assert(removedHatIds.every(id => !visibleHatIds.includes(id)));
      await page.locator('#search').fill('n_gaarahead');
      assert.equal(await page.locator('#items article').count(), 0);
      await page.locator('#search').fill('');
      await page.locator('#tab-models').click();
      assert.equal(await page.locator('#model-items article').count(), playerModels.length);
      await page.locator('#tab-models').press('ArrowRight');
      assert.equal(await page.locator('#tab-hats').getAttribute('aria-selected'), 'true');
      await page.locator('#items .card-cart-button').first().click();
      assert.equal(await page.locator('[data-cart-item^="weapon:"]').count(), 0);
      const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('zm-rush-cart')));
      assert(saved.some(item => item.type === 'hat') && saved.some(item => item.type === 'weapon'));
      assert.deepEqual(weaponRequests, []);
      assert.deepEqual(errors, []);
    } finally {await context.close();}
  }
}

try {
  browser = await chromium.launch({
    executablePath: process.env.MINI_APP_CHROMIUM || undefined,
    headless: true,
    args: ['--use-gl=angle', '--use-angle=swiftshader'],
  });
  if (hiddenWeaponsOnly) {
    await assertWeaponsHidden();
    console.log('The live configuration exposes only hats and models.');
  } else if (telegramOnly) {
    await assertTelegramBoot();
    console.log('Focused Telegram SDK browser smoke passed: pending, late, blocked and failed SDK.');
  } else if (weaponFitOnly) {
    await assertWeaponFitting();
    console.log('Weapon fitting browser smoke passed.');
  } else if (motionOnly) {
    await assertMotionPages();
    console.log('Focused motion browser smoke passed.');
  } else {
  await assertWeaponsHidden();
  await assertWeaponFitting();
  await assertCostumeFitting();
  await assertTelegramBoot();
  {
    const {page, errors, requestFailures, context} = await newPage(1280, 800);
    try {
      let outage = true;
      let failures = 0;
      await page.route(defaultModel, async route => {
        // The prefetch can fail before the app attaches to the same load. Keep
        // the initial outage active through both possible attempts.
        if (!outage) return route.continue();
        failures++;
        await route.fulfill({status: 503, body: 'Simulated temporary outage'});
      });
      await page.goto(origin + mount);
      await assertCompactPreview(page);
      const retry = await waitForRetry(page, errors, requestFailures);
      assert(failures > 0);
      await page.locator('#tab-models').click();
      await page.locator(models).first().waitFor({state: 'visible'});
      assert(await page.locator(models).first().isEnabled(), 'Model picker must remain available after an error');
      outage = false;
      await retry.click();
      await loadOk(page);
      assert.equal(await page.locator('#motion').inputValue(), 'run');
      assert.equal(await page.locator('#pause').getAttribute('aria-pressed'), 'false');
      assert.equal(await retry.isVisible(), false);
      assert(await page.evaluate(() => window.swipesDisabled));
      await assertDesktopCartButton(page, '#tab-hats', '#items article');
      await assertDesktopCartButton(page, '#tab-models', '#model-items article');
      assert.equal(await page.locator('#model-items .catalog-item-price').count(), playerModels.length);
      assert.equal(await page.locator('[data-model-id="gign"] .catalog-item-price').textContent(), 'Бесплатно');
      assert.equal(await page.locator('[data-model-id="p_chick"] .catalog-item-price').textContent(), '$250 / месяц');
      assert.equal(await page.locator('[data-model-id="p_itsuki"] .catalog-item-price').textContent(), '$9 / месяц');
      await assertPurchase(page, 'CT', /^Бесплатно$/);
      assert.equal(await page.locator('#model-price').textContent(), 'Бесплатно');
      const freeModelButton = page.locator('[data-model-id="gign"] .card-cart-button');
      await freeModelButton.click();
      const freeCart = await openCart(page, '#cart-open-top');
      await assertCartTotal(freeCart, 'USD:month', /^Бесплатно$/);
      assert.equal(await freeCart.locator('[data-cart-unknown]').count(), 0);
      const freeDraft = new URL(await page.locator('#cart-checkout').getAttribute('href')).searchParams.get('text');
      assert.match(freeDraft, /CT.*Бесплатно/);
      await page.keyboard.press('Escape');
      await freeModelButton.click();
      await assertCartCount(page, 0);
      await page.locator('[data-language="en"]').click();
      await page.waitForFunction(() => document.getElementById('model-price').textContent === 'Free');
      assert.equal(await page.locator('[data-model-id="dobby"] .catalog-item-price').textContent(), '$30 / month');
      await page.locator('[data-language="ru"]').click();
      await assertDesktopCartButton(page, '#tab-weapons', '#weapon-items article');
      await page.locator('#tab-weapons').click();
      await page.locator('#weapons-panel').waitFor({state: 'visible'});
      const weapon = page.locator('[data-weapon-id="ak-47-dollar"] .item-pick');
      await page.locator('#weapon-search').fill('Dollar');
      assert.equal(await page.locator('#weapon-items article').count(), 1);
      assert.equal(await weapon.locator('.catalog-item-price').textContent(), '$9 / месяц');
      const thumbnail = weapon.locator('img');
      await page.waitForFunction(() => document.querySelector('#weapon-items img')?.naturalWidth > 0);
      assert.match(await thumbnail.getAttribute('src'), /ak-47-dollar\.webp\?v=2$/);
      await weapon.click();
      await loadOk(page);
      assert.equal(await weapon.getAttribute('aria-pressed'), 'true');
      await assertPurchase(page, 'AK-47 | Dollar', /^\$9 \/ месяц$/);
      assert.equal(await page.locator('#weapon-price').textContent(), 'Оружие · $9 / месяц');
      await page.locator('#weapon-search').fill('Tron');
      const tron = page.locator('[data-weapon-id="ak-47-tron"] .item-pick');
      await tron.click();
      await loadOk(page);
      assert.equal(await tron.getAttribute('aria-pressed'), 'true');
      await assertPurchase(page, 'AK-47 | Tron', /^\$9 \/ месяц$/);
      await page.locator('#tab-weapons').press('Home');
      assert.equal(await page.locator('#tab-hats').getAttribute('aria-selected'), 'true');
      await assertOffscreenStudio(page);
      await page.locator('#motion').selectOption('walk');
      await page.locator('#tab-hats').press('ArrowRight');
      await page.reload();
      await loadOk(page);
      assert.equal(await page.locator('#motion').inputValue(), 'walk');
      assert.equal(await page.locator('#tab-models').getAttribute('aria-selected'), 'true');
      await page.goto(origin + mount + '?tab=weapons');
      await loadOk(page);
      assert.equal(await page.locator('#tab-weapons').getAttribute('aria-selected'), 'true');
      await page.goto(origin + mount);
      await loadOk(page);
      assert.equal(await page.locator('#motion').inputValue(), 'walk');
      assert.equal(await page.locator('#tab-models').getAttribute('aria-selected'), 'true');
      for (const spelling of ['елка', 'ёлка']) {
        await page.locator('#model-search').fill(spelling);
        assert.deepEqual(await page.locator('#model-items [data-model-id]').evaluateAll(cards =>
          cards.map(card => card.dataset.modelId)), ['xmastree']);
      }
      await page.locator('#model-search').fill('Скирк');
      await page.locator('[data-model-id="p_skirk"] .model-pick').click();
      await loadOk(page);
      assert.equal(await page.locator('#model-label').textContent(), 'Скирк');
      await waitForStudioDraw(page);
      await page.locator('#model-search').fill('Зоро');
      await page.locator('[data-model-id="p_roronoa_zoro"] .model-pick').click();
      await loadOk(page);
      await page.locator('#head').click();
      await page.locator('#motion').selectOption('static');
      // Static mode can finish its only redraw before selectOption returns.
      await page.waitForFunction(() => window.studioDraws > window.studioDrawsAtMotionChange);
      assert.equal(await page.locator('#head').getAttribute('aria-pressed'), 'true');
      await page.locator('#snapshot').click();
      assert.match(await page.locator('#photo').getAttribute('src'), /^data:image\/png;base64,/);
      await page.locator('#close-photo').click();
      await page.locator('#motion').selectOption('walk');
      await waitForStudioDraw(page);
      await page.locator('#full').click();
      for (const [id, amount] of [['p2_fubuki', 10], ['p2_jerry_small', 100], ['p2_panther_small', 30], ['p2_small_gangle', 30], ['p2_amongus', 10]]) {
        const model = playerModels.find(item => item.id === id);
        await page.locator('#model-search').fill(model.name);
        const card = page.locator('[data-model-id="' + id + '"]');
        assert.equal(await card.locator('.catalog-item-price').textContent(), '$' + amount + ' / месяц');
        await card.locator('.model-pick').click();
        await loadOk(page);
        await assertPurchase(page, model.name, new RegExp('^\\$' + amount + ' / месяц$'));
        assert.equal(await page.locator('#model-price').textContent(), '$' + amount + ' / месяц');
      }
      await page.locator('#model-search').fill('');
      await page.locator('[data-model-filter="small"]').click();
      for (const id of ['p2_jerry_small', 'p2_panther_small', 'p2_small_gangle']) {
        assert.equal(await page.locator('[data-model-id="' + id + '"]').count(), 1);
      }
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  }
  {
    const {page, errors, requestFailures, context} = await newPage(390, 844);
    try {
      await page.route(defaultModel, route => route.fulfill({
        status: 503, body: 'Simulated unavailable model',
      }));
      await page.goto(origin + mount + '?tab=weapons');
      await page.locator('#weapons-panel').waitFor({state: 'visible'});
      assert.equal(await page.locator('#tab-weapons').getAttribute('aria-selected'), 'true');
      await assertCompactPreview(page);
      await waitForRetry(page, errors, requestFailures);
      assert.equal(await page.locator('#cart-add').isEnabled(), false, 'Cannot add a model before it has loaded');
      await page.locator('#tab-models').click();
      await assertCartCount(page, 0);
      const dobbyCard = page.locator('#model-items [data-model-id="dobby"]');
      await addFromCard(page, dobbyCard, 'Добби', 1);
      assert(await page.locator('#retry-model').isVisible(), 'Adding a model must not start loading it');
      await dobbyCard.locator('.model-pick').click();
      await loadOk(page);
      await assertPurchase(page, 'Добби', /^\$30 \/ месяц$/);
      assert.equal(await page.locator('#model-price').textContent(), '$30 / месяц');
      assert.equal(await page.locator('#cart-add').isEnabled(), false, 'Selected offer must reflect a direct add');
      await page.locator('#tab-hats').click();
      await page.locator('#quick-preview').click();
      await page.evaluate(() => window.scrollTo(0, 600));
      await page.waitForFunction(() => {
        const {top, bottom} = document.getElementById('viewport').getBoundingClientRect();
        return window.scrollY >= 600 && bottom > 0 && top < innerHeight;
      });
      await waitForStudioDraw(page);
      const bunnyCard = page.locator('#items [data-id="bunny"]');
      const hat = await bunnyCard.locator('.item-name').textContent();
      await addFromCard(page, bunnyCard, hat, 2);
      assert.equal(await page.locator('#hat-price').isVisible(), false);
      await page.locator('#quick-preview').click();
      await bunnyCard.locator('.item-pick').click();
      await page.locator('#purchase-options').waitFor({state: 'visible'});
      await assertPurchase(page, hat, /^\$5 \/ месяц$/);
      assert.equal(await page.locator('#cart-add').isEnabled(), false);
      assert.equal(await page.locator('#hat-price').textContent(), 'Шапка · $5 / месяц');
      await page.locator('[data-product-type="model"]').click();
      await assertPurchase(page, 'Добби', /^\$30 \/ месяц$/);
      assert.equal(await page.locator('#cart-add').isEnabled(), false, 'Choosing an added product must not enable duplicates');
      await page.locator('[data-product-type="hat"]').click();
      await assertPurchase(page, hat, /^\$5 \/ месяц$/);
      await page.locator('#tab-weapons').click();
      await page.locator('#weapon-filters [data-category="knife"]').click();
      const knifeCard = page.locator('[data-weapon-id="butterfly-knife-doppler-sapphire"]');
      const knife = knifeCard.locator('.item-pick');
      await addFromCard(page, knifeCard, 'Butterfly Knife | Doppler Sapphire', 3);
      assert.equal(await page.locator('#weapon-price').isVisible(), false);
      await knife.click();
      await loadOk(page);
      await assertPurchase(page, 'Butterfly Knife | Doppler Sapphire', /^\$9 \/ месяц$/);
      assert.equal(await page.locator('#cart-add').isEnabled(), false);
      assert(await page.locator('#model-price').isVisible());
      assert(await page.locator('#weapon-price').isVisible());
      const modelBadge = await page.locator('#model-price').boundingBox();
      const weaponBadge = await page.locator('#weapon-price').boundingBox();
      const hatBadge = await page.locator('#hat-price').boundingBox();
      const viewControls = await page.locator('.view-controls').boundingBox();
      assert(modelBadge.x + modelBadge.width <= weaponBadge.x, 'Both prices should fit side by side');
      assert(weaponBadge.y + weaponBadge.height <= viewControls.y, 'Price badges should clear camera controls');
      assert(hatBadge.y + hatBadge.height <= viewControls.y, 'Hat price should clear camera controls');
      await page.locator('#tab-hats').click();
      const knight = page.locator('#items [data-id="knight"] .item-pick');
      assert.equal(await knight.locator('.catalog-item-price').textContent(), '$600 · навсегда ∞');
      await knight.click();
      await loadOk(page);
      await assertPurchase(page, 'Рыцарь', /^\$600 · навсегда ∞$/);
      await addToCart(page, 4);
      assert.equal(await page.locator('#hat-price').textContent(), 'Шапка · $600 · навсегда ∞');
      await page.locator('#remove').click();
      await loadOk(page);
      assert.equal(await page.locator('#hat-price').isVisible(), false);
      await page.locator('#tab-models').click();
      await page.locator('#model-items [data-model-id="p_small_sonic"] .model-pick').click();
      await loadOk(page);
      assert.equal(await knife.getAttribute('aria-pressed'), 'true');
      await page.locator('#tab-weapons').click();
      await page.locator('#remove-weapon').click();
      assert.equal(await knife.getAttribute('aria-pressed'), 'false');
      assert.equal(await page.locator('#weapon-price').isVisible(), false);

      let cart = await openCart(page, '#cart-open-bottom');
      assert.equal(await cart.locator('[data-cart-item]').count(), 4);
      assert.equal(await cart.locator('[data-cart-total="RUB:month"]').count(), 0);
      await assertCartTotal(cart, 'USD:month', /\$44\s*\/\s*месяц/);
      await assertCartTotal(cart, 'USD:lifetime', /\$600.*навсегда/);
      await page.keyboard.press('Escape');
      assert.equal(await cart.isVisible(), false);

      // Legacy stored cart prices must be replaced with the current catalog prices.
      await page.evaluate(() => {
        const saved = JSON.parse(localStorage.getItem('zm-rush-cart'));
        const dobby = saved.find(item => item.type === 'model' && item.id === 'dobby');
        dobby.price = {amount: 3000, currency: 'RUB', period: 'month'};
        localStorage.setItem('zm-rush-cart', JSON.stringify(saved));
      });
      await page.reload();
      await loadOk(page);
      await assertCartCount(page, 4);
      await page.locator('#tab-hats').click();
      await assertCardCartButton(bunnyCard, hat, true);
      cart = await openCart(page, '#cart-open-top');
      assert.equal(await cart.locator('[data-cart-item]').count(), 4);
      await assertCartTotal(cart, 'USD:month', /\$44\s*\/\s*месяц/);
      assert.equal(await cart.locator('[data-cart-total="RUB:month"]').count(), 0);
      await cart.locator('[data-cart-item="hat:bunny"] [data-cart-remove]').click();
      await assertCartCount(page, 3);
      assert.equal(await cart.locator('[data-cart-item="hat:bunny"]').count(), 0);
      await assertCartTotal(cart, 'USD:month', /\$39\s*\/\s*месяц/);
      await assertCheckout(page, ['Добби', 'Butterfly Knife | Doppler Sapphire', 'Рыцарь'], [hat]);
      await page.keyboard.press('Escape');
      await assertCardCartButton(bunnyCard, hat, false);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  }
  await assertMotionPages();
  for (const width of [1280, 390]) {
    const {page, context, errors} = await newPage(width, 844);
    try {
      await page.addInitScript(() => {
        localStorage.setItem('zm-rush-language', 'ru');
        localStorage.setItem('zm-rush-checkout-language', 'ru');
      });
      await page.route('https://telegram.org/js/telegram-web-app.js', route => route.fulfill({
        contentType: 'text/javascript', body: 'window.Telegram={WebApp:{initData:"test-init-data",ready(){},expand(){},isVersionAtLeast(){return false},openTelegramLink(url){window.purchaseUrl=url}}};',
      }));
      let botLanguage = 'es';
      await page.route('https://zmrush-ze-shop.miyagi675.workers.dev/catalog-language', route => {
        assert.equal(route.request().method(), 'POST');
        assert.deepEqual(route.request().postDataJSON(), {initData: 'test-init-data'});
        return route.fulfill({contentType: 'application/json', body: JSON.stringify({language: botLanguage})});
      });
      await page.goto(origin + mount + '?lang=de');
      await loadOk(page);
      await page.waitForFunction(() => localStorage.getItem('zm-rush-checkout-language') === 'es');
      await page.locator('#tab-models').click();
      await page.locator('#model-search').fill('Dobby');
      await addFromCard(page, page.locator('[data-model-id="dobby"]'), 'Добби', 1);
      await page.locator('#tab-hats').click();
      await page.locator('#search').fill('Bunny');
      await addFromCard(page, page.locator('[data-id="bunny"]'), 'Заяц', 2);
      const cart = await openCart(page, '#cart-open-top');
      const draftText = async () => new URL(await page.locator('#cart-checkout').getAttribute('href')).searchParams.get('text');
      const spanish = await draftText();
      assert.match(spanish, /^¡Hola!/);
      assert.match(spanish, /Modelo «Dobby» — \$30 \/ mes/);
      assert.match(spanish, /Sombrero «Bunny» — \$5 \/ mes/);
      assert.match(spanish, /\$35 \/ mes/);
      assert.doesNotMatch(spanish, /[А-Яа-яЁё]/);
      await page.keyboard.press('Escape');
      for (const [language, greeting, period] of [['ru', 'Здравствуйте!', 'месяц'], ['en', 'Hello!', 'month']]) {
        await page.locator('[data-language="' + language + '"]').click();
        await openCart(page, '#cart-open-top');
        const text = await draftText();
        assert(text.startsWith(greeting));
        assert(text.includes('$35 / ' + period));
        if (language === 'en') assert.doesNotMatch(text, /[А-Яа-яЁё]/);
        await page.keyboard.press('Escape');
      }
      // The latest language stored by the bot wins over an old catalog link and local preference.
      botLanguage = 'fr';
      await page.reload();
      await loadOk(page);
      await page.waitForFunction(() => localStorage.getItem('zm-rush-checkout-language') === 'fr');
      await openCart(page, '#cart-open-top');
      assert.match(await draftText(), /^Bonjour !/);
      assert.match(await draftText(), /\$35 \/ mois/);
      assert.equal(await cart.locator('[data-cart-item]').count(), 2);
      assert.deepEqual(errors, []);
    } finally {await context.close();}
  }
  console.log('Browser smoke passed: loading, fitting, motion playback, cart checkout and bot-language synchronization on desktop and mobile.');
  }
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise(done => server.close(done));
}
