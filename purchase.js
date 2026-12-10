import {cartDraft, productKey, restoreCart, summarizeCart} from './cart.js?v=6';
import {checkoutLocale} from './checkout-locales.js?v=1';

const productTypes = new Map([
  ['model', 'Модель'],
  ['hat', 'Шапка'],
  ['weapon', 'Оружие'],
]);
const periods = new Map([
  ['day', 'день'],
  ['week', 'неделя'],
  ['month', 'месяц'],
  ['year', 'год'],
]);

export function productPrice(price, type) {
  if (!price || !Number.isFinite(price.amount) || price.amount < 0) return type === 'hat' ? '?' : 'Цена по запросу';
  if (price.amount === 0) return 'Бесплатно';

  const amount = new Intl.NumberFormat(price.currency === 'USD' ? 'en-US' : 'ru-RU', {
    style: 'currency',
    currency: price.currency,
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  }).format(price.amount);
  const period = periods.get(price.period);
  if (price.period === 'lifetime') return amount + ' · навсегда ∞';
  return period ? amount + ' / ' + period : amount;
}

export function setupPurchase(getProducts, isBusy, catalogProducts, {suspendedTypes = []} = {}) {
  const dialog = document.getElementById('cart-dialog');
  const items = document.getElementById('cart-items');
  const totals = document.getElementById('cart-totals');
  const empty = document.getElementById('cart-empty');
  const add = document.getElementById('cart-add');
  const checkout = document.getElementById('cart-checkout');
  const checkoutStatus = document.createElement('p');
  checkoutStatus.id = 'cart-checkout-status';
  checkoutStatus.setAttribute('role', 'status');
  items.before(checkoutStatus);
  const storageKey = 'zm-rush-cart';
  const counters = document.querySelectorAll('[data-cart-count]');
  const cardCartIcon = document.createElement('template');
  cardCartIcon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4h2l2.4 11h11.8l2-8H6"/><circle cx="9" cy="20" r="1"/><circle cx="18" cy="20" r="1"/></svg><span aria-hidden="true">+</span>';
  const options = document.getElementById('purchase-options');
  const name = document.getElementById('purchase-name');
  const price = document.getElementById('purchase-price');
  const choices = new Map();
  let selectedType = 'model';
  let selected = null;
  let cart = loadCart();
  let cartKeys = new Set();
  let draft = null;
  const savedLocale = key => {try {return checkoutLocale(localStorage.getItem(key));} catch {return null;}};
  let locale = checkoutLocale(new URLSearchParams(location.search).get('lang'))
    || savedLocale('zm-rush-checkout-language') || savedLocale('zm-rush-language')
    || checkoutLocale(document.documentElement.lang) || 'ru';
  let localeRevision = 0;
  let pendingLanguage = null;
  let pendingLanguageRevision = null;

  function setCheckoutLocale(value) {
    const next = checkoutLocale(value);
    if (!next) return;
    locale = next;
    try {localStorage.setItem('zm-rush-checkout-language', locale);} catch {}
    refreshDraft();
  }

  function syncBotLanguage() {
    const initData = window.Telegram?.WebApp?.initData;
    if (!initData || pendingLanguage) return pendingLanguage;
    const revision = localeRevision;
    pendingLanguageRevision = revision;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);
    pendingLanguage = (async () => {
      try {
        const response = await fetch('https://zmrush-ze-shop.miyagi675.workers.dev/catalog-language', {
          method: 'POST', headers: {'content-type': 'application/json'}, credentials: 'omit',
          body: JSON.stringify({initData}), signal: controller.signal,
        });
        if (!response.ok) return;
        const result = await response.json();
        if (revision === localeRevision) setCheckoutLocale(result.language);
      } catch {}
    })().finally(() => {
      clearTimeout(timeout);
      pendingLanguage = null;
      pendingLanguageRevision = null;
      refreshDraft();
    });
    refreshDraft();
    return pendingLanguage;
  }

  function refreshDraft() {
    const waitingForLanguage = cart.length > 0 && pendingLanguageRevision === localeRevision;
    draft = waitingForLanguage ? null : cartDraft(cart, checkout.dataset.sellerUrl, {locale});
    if (draft?.url) checkout.href = draft.url;
    else checkout.removeAttribute('href');
    checkout.hidden = !draft?.url;

    let message = '';
    if (waitingForLanguage) message = 'Подготавливаем ссылку на продавца…';
    else if (draft?.tooLong) message = 'Заказ слишком длинный для Telegram. Уберите часть товаров и оформите их отдельным заказом.';
    else if (cart.length && !draft?.url) message = 'Не удалось подготовить ссылку на продавца.';
    checkoutStatus.textContent = message;
    checkoutStatus.hidden = !message;
  }

  for (const [type, label] of productTypes) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.productType = type;
    button.textContent = label;
    button.onclick = () => refresh(type);
    options.append(button);
    choices.set(type, button);
  }

  function savedCartRefs() {
    try {
      const refs = JSON.parse(localStorage.getItem(storageKey) || '[]');
      return Array.isArray(refs) ? refs : [];
    } catch { return []; }
  }

  function loadCart() {
    try {
      return restoreCart(savedCartRefs(), catalogProducts);
    } catch {
      return [];
    }
  }

  function saveCart() {
    try {
      const suspended = suspendedTypes.length
        ? savedCartRefs().filter(ref => suspendedTypes.includes(ref?.type))
        : [];
      localStorage.setItem(storageKey, JSON.stringify([...cart.map(({type, id}) => ({type, id})), ...suspended]));
    } catch {}
    renderCart();
    refresh();
  }

  function addProduct(product) {
    const key = productKey(product);
    if (!key || cartKeys.has(key)) return;
    cart = [...cart, product];
    saveCart();
  }

  function removeProduct(key) {
    cart = cart.filter(entry => productKey(entry) !== key);
    saveCart();
  }

  function updateCardCartButton(button) {
    const inCart = cartKeys.has(button.dataset.cartKey);
    const label = (inCart ? 'Убрать из корзины: ' : 'Добавить в корзину: ') + button.dataset.productName;
    button.setAttribute('aria-pressed', String(inCart));
    button.lastElementChild.textContent = inCart ? '−' : '+';
    button.setAttribute('aria-label', label);
    button.title = label;
  }

  function createCartButton(product) {
    const button = document.createElement('button');
    button.className = 'card-cart-button';
    button.type = 'button';
    button.dataset.cartKey = productKey(product);
    button.dataset.productName = product.name;
    button.append(cardCartIcon.content.cloneNode(true));
    button.onclick = event => {
      event.stopPropagation();
      if (cartKeys.has(button.dataset.cartKey)) removeProduct(button.dataset.cartKey);
      else addProduct(product);
    };
    updateCardCartButton(button);
    return button;
  }

  function renderCart() {
    const rows = document.createDocumentFragment();
    for (const product of cart) {
      const row = document.createElement('li');
      row.dataset.cartItem = productKey(product);
      const details = document.createElement('div');
      const title = document.createElement('strong');
      title.textContent = product.name;
      const meta = document.createElement('small');
      meta.textContent = productTypes.get(product.type) + ' · ' + productPrice(product.price, product.type);
      details.append(title, meta);

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'secondary cart-remove';
      remove.dataset.cartRemove = productKey(product);
      remove.textContent = 'Убрать из корзины';
      remove.onclick = () => {
        removeProduct(productKey(product));
        const next = items.querySelector('[data-cart-remove]') || document.getElementById('cart-close');
        next.focus();
      };
      row.append(details, remove);
      rows.append(row);
    }
    items.replaceChildren(rows);

    const {totals: groups, unknownCount} = summarizeCart(cart);
    totals.replaceChildren();
    for (const group of groups) {
      const line = document.createElement('li');
      line.dataset.cartTotal = group.currency + ':' + (group.period || 'once');
      line.textContent = productPrice(group);
      totals.append(line);
    }
    if (unknownCount) {
      const line = document.createElement('li');
      line.dataset.cartUnknown = '';
      line.textContent = 'Цена по запросу: ' + unknownCount;
      totals.append(line);
    }
    empty.hidden = cart.length > 0;
    document.getElementById('cart-summary').hidden = cart.length === 0;
    for (const counter of counters) counter.textContent = String(cart.length);
    const previousCartKeys = cartKeys;
    cartKeys = new Set(cart.map(productKey));
    for (const button of document.querySelectorAll('.card-cart-button')) {
      const key = button.dataset.cartKey;
      if (previousCartKeys.has(key) !== cartKeys.has(key)) updateCardCartButton(button);
    }
    refreshDraft();
  }

  function refresh(preferredType) {
    const products = new Map(getProducts().filter(Boolean).map(product => [product.type, product]));
    if (products.has(preferredType)) selectedType = preferredType;
    if (!products.has(selectedType) && products.size) selectedType = products.keys().next().value;

    const busy = isBusy();
    options.hidden = products.size < 2;
    for (const [type, button] of choices) {
      button.hidden = !products.has(type);
      button.disabled = busy;
      button.setAttribute('aria-pressed', String(type === selectedType && products.has(type)));
    }

    selected = products.get(selectedType);
    name.textContent = selected?.name || 'Товар не выбран';
    price.hidden = !selected;
    price.textContent = selected ? productPrice(selected.price, selected.type) : '';
    const inCart = selected && cartKeys.has(productKey(selected));
    add.textContent = inCart ? 'Уже в корзине' : 'Добавить в корзину';
    add.disabled = busy || !selected || Boolean(inCart);
  }

  add.onclick = () => {
    if (!add.disabled && selected) addProduct(selected);
  };
  for (const opener of document.querySelectorAll('[data-cart-open]')) {
    opener.onclick = () => {
      if (!dialog.open) dialog.showModal();
    };
  }
  document.getElementById('cart-close').onclick = () => dialog.close();
  window.addEventListener('storage', event => {
    if (event.key !== storageKey) return;
    cart = loadCart();
    renderCart();
    refresh();
  });

  window.addEventListener('zm-rush:languagechange', event => {
    localeRevision++;
    setCheckoutLocale(event.detail);
  });

  function connectTelegram(telegram) {
    try { telegram.onEvent?.('activated', syncBotLanguage); } catch {}
    // A language chosen while the SDK was loading wins over its initial lookup.
    if (localeRevision === 0) syncBotLanguage();
  }

  checkout.onclick = event => {
    event.stopPropagation();
    if (!draft?.url || checkout.hidden) {
      event.preventDefault();
      return;
    }

    const tg = window.Telegram?.WebApp;
    try {
      // iOS Mini App navigation can drop the chat draft.
      if (tg?.platform === 'ios' && tg.openLink) {
        tg.openLink(draft.url, {try_browser: 'safari'});
        event.preventDefault();
        return;
      }
      if (tg?.openTelegramLink) {
        tg.openTelegramLink(draft.url);
        event.preventDefault();
      }
    } catch {}
  };

  renderCart();
  refresh();
  setCheckoutLocale(locale);
  return {refresh, createCartButton, connectTelegram};
}
