"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { CONFIG } = require("../extension/shared/cloud-sync-runtime.js");

const html = fs.readFileSync(path.join(__dirname, "../extension/sync/sync.html"), "utf8");
const script = fs.readFileSync(path.join(__dirname, "../extension/sync/sync.js"), "utf8");
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(setImmediate); };

async function openPage(options = {}) {
  const nodes = Object.fromEntries([...html.matchAll(/<[^>]+\bid="([^"]+)"[^>]*>/g)].map(([tag, id]) => [id, {
    id, value: "", checked: false, hidden: /\bhidden\b/.test(tag), disabled: /\bdisabled\b/.test(tag),
    attributes: {}, setAttribute(name, value) { this.attributes[name] = value; },
    listeners: {}, addEventListener(name, callback) { this.listeners[name] = callback; }
  }]));
  const documentListeners = {};
  let poll;
  const messages = [];
  const requests = [];
  let permissionResolver;
  let changeListener;
  let statusResolver;
  let deferredStatus = false;
  let transportError = Boolean(options.transportError);
  let permissionReads = 0;
  let current = { ok: true, configured: true, consent: false, signedIn: false, config: CONFIG, ...options.status };
  const context = {
    AnyDownloadI18n: options.i18n || require("../extension/shared/i18n.js"),
    URL, Date, console, setInterval: callback => { poll = callback; return 1; }, clearInterval() {},
    document: {
      querySelectorAll: () => Object.values(nodes),
      addEventListener: (name, callback) => { documentListeners[name] = callback; }
    },
    addEventListener() {},
    browser: {
      extension: { inIncognitoContext: Boolean(options.extensionPrivate) },
      tabs: { getCurrent: async () => ({ incognito: Boolean(options.tabPrivate) }) },
      permissions: {
        getAll: async () => {
          permissionReads += 1;
          return options.legacy ? { origins: [] } : { origins: [], data_collection: [] };
        },
        request: value => {
          requests.push(JSON.parse(JSON.stringify(value)));
          return new Promise(resolve => { permissionResolver = resolve; });
        }
      },
      runtime: {
        sendMessage: async message => {
          messages.push(message);
          if (transportError) throw new Error("Access token: do-not-display");
          if (message.action === "status" && options.gate) {
            const answer = { ...current };
            await options.gate;
            return answer;
          }
          if (message.action === "sync" && options.syncResult) {
            current = { ...current, ...options.syncResult };
            changeListener({ "cloudSyncStatus:v1": { newValue: {} } }, "local");
            return { ...current, ok: false };
          }
          if (message.action === "status" && options.deferStatus && !deferredStatus) {
            deferredStatus = true;
            await new Promise(resolve => { statusResolver = resolve; });
          }
          if (message.action === "signin") current = { ...current, signedIn: true, consent: true, accountBound: true, email: "test@example.com" };
          if (["pause", "resume"].includes(message.action)) current = { ...current, autoSync: message.action === "resume" };
          if (message.action === "signout") current = { ...current, signedIn: false };
          return current;
        }
      },
      storage: { onChanged: { addListener: callback => { changeListener = callback; } } }
    }
  };
  vm.runInNewContext(script, context);
  documentListeners.DOMContentLoaded();
  await flush();
  return {
    nodes, messages, requests,
    permissionReads: () => permissionReads,
    async updateStatus(values) { current = { ...current, ...values }; changeListener({ "cloudSyncStatus:v1": { newValue: {} } }, "local"); await flush(); },
    async tick() { poll(); await flush(); },
    async resolveStatus() { statusResolver(); await flush(); },
    setTransportError(value) { transportError = value; },
    resolvePermission: granted => permissionResolver(granted),
    storageChanged: () => changeListener({ cloudSyncState: { newValue: {} } }, "local")
  };
}

// The Ukrainian text comes from the shipped dictionary.
function ukrainianDictionary() {
  for (const candidate of ["../extension/locales/uk.js"]) {
    try { return require(candidate); } catch (_error) { /* Try the next source. */ }
  }
  return null;
}

async function ukrainianChecks() {
  const dictionary = ukrainianDictionary();
  if (!dictionary) return;
  const i18n = require("../extension/shared/i18n.js").create({ language: "uk", locales: { uk: dictionary } });
  const signedOut = await openPage({ i18n });
  assert.equal(signedOut.nodes["status-badge"].textContent, "Не підключено");
  assert.equal(signedOut.nodes["account-email"].textContent, "Хмарна синхронізація");
  signedOut.nodes["signin-button"].listeners.click();
  assert.equal(signedOut.nodes["error-banner"].textContent, "Перш ніж продовжити, погодьтеся на хмарну синхронізацію вище.");

  const failing = await openPage({ i18n, status: {
    consent: true, signedIn: true, accountBound: true, email: "test@example.com",
    lastSync: Date.now() - 5 * 60 * 1000, error: "Cloud request failed (503). Please try again."
  } });
  const text = id => failing.nodes[id].textContent;
  assert.equal(text("error-banner"), "Не вдалося виконати запит до хмари (503). Спробуйте ще раз.",
    "A status error from the cloud runtime is translated where it is shown");
  assert.equal(text("status-badge"), "Потребує уваги");
  assert.equal(text("account-email"), "test@example.com");
  assert.equal(text("sync-button"), "Повторити синхронізацію");
  assert.equal(text("signout-button"), "Вийти");
  assert.equal(text("auto-label"), "Увімкнено");
  assert.equal(text("last-sync"), "Остання успішна синхронізація: 5 хв тому");
  assert.match(text("account-note"), /^Після виходу локальні й хмарні дані зберігаються\./);
  await failing.updateStatus({ error: "Your cloud session expired. Sign in again." });
  assert.equal(text("error-banner"), "Термін дії вашого хмарного сеансу минув. Увійдіть знову.");
  await failing.updateStatus({ error: "Something Firefox said" });
  assert.equal(text("error-banner"), "Something Firefox said", "Unknown text is shown unchanged");
  await failing.updateStatus({ error: "", lastSync: Date.now() });
  assert.equal(failing.nodes["error-banner"].hidden, true);
  assert.equal(text("last-sync"), "Остання успішна синхронізація: щойно");
  assert.equal(text("status-badge"), "Підключено");
}

async function run() {
  for (const options of [{ tabPrivate: true }, { extensionPrivate: true }]) {
    const page = await openPage(options);
    assert.equal(page.messages.length, 0, "Private sync pages cannot read account status");
    assert.equal(page.requests.length, 0);
    assert.equal(page.permissionReads(), 0, "Private pages must return before reading cloud permissions");
    assert.equal(page.nodes["sync-card"].hidden, true);
    assert.equal(page.nodes["private-notice"].hidden, false);
  }

  const page = await openPage();
  const get = id => page.nodes[id];
  assert.equal(get("sync-card").hidden, false);
  assert.equal(get("project-url"), undefined, "Users never configure the shared project");
  assert.equal(get("public-key"), undefined);
  assert.equal(get("sync-consent").checked, false, "Bundled configuration is not consent");
  assert.equal(get("signin-button").disabled, true);
  assert.equal(get("sync-purpose").hidden, false);
  assert.equal(get("automatic-section").hidden, true);
  get("signin-button").listeners.click();
  assert.equal(page.requests.length, 0, "A click cannot bypass unchecked consent");
  get("sync-consent").checked = true;
  get("sync-consent").listeners.change();
  assert.equal(get("signin-button").disabled, false);
  get("signin-button").listeners.click();
  assert.equal(page.requests.length, 1, "Permission is requested synchronously from the click handler");
  assert.deepEqual(page.requests[0], {
    origins: [`${CONFIG.url}/*`],
    data_collection: ["authenticationInfo", "personallyIdentifyingInfo", "browsingActivity", "websiteActivity", "websiteContent"]
  });
  assert.equal(page.messages.length, 1, "Sign-in waits for permission approval");
  assert.equal(get("status-badge").textContent, "Permission requested", "Permission approval must not be described as an active sync");
  page.resolvePermission(false);
  await flush();
  assert.equal(page.messages.length, 1, "Denied permission must not start sign-in");
  assert.match(get("error-banner").textContent, /not granted/);
  page.storageChanged();
  await flush();
  assert.equal(get("sync-consent").checked, true, "Status refresh preserves the user's consent choice");
  get("signin-button").listeners.click();
  page.resolvePermission(true);
  await flush();
  assert.equal(page.messages.at(-1).action, "signin", "One click signs in without a configuration step");
  assert.equal(page.messages.at(-1).consent, true);
  assert.equal(page.messages.at(-1).config, undefined);
  assert.match(get("account-email").textContent, /test@example.com/);
  assert.equal(get("sync-purpose").hidden, true, "Connected users should see their identity and controls without the sign-in introduction");
  const beforeSync = page.requests.length;
  get("sync-button").listeners.click();
  assert.equal(page.requests.length, beforeSync + 1, "Sync now can restore permissions without signing out");
  page.resolvePermission(true);
  await flush();
  assert.equal(page.messages.at(-1).action, "sync");
  get("signout-button").listeners.click();
  await flush();
  assert.equal(page.messages.at(-1).action, "signout");
  assert.equal(get("account-note").hidden, false);
  assert.match(get("account-note").textContent, /same account to reconnect/);
  assert.equal(get("sync-consent").checked, true, "Signing out must preserve previously granted consent");
  const beforeSignin = page.requests.length;
  get("signin-button").listeners.click();
  assert.equal(page.requests.length, beforeSignin + 1, "Re-login re-requests revoked permissions in the click stack");
  page.resolvePermission(true);
  await flush();

  const legacy = await openPage({ legacy: true });
  legacy.nodes["sync-consent"].checked = true;
  legacy.nodes["signin-button"].listeners.click();
  assert.deepEqual(legacy.requests[0], { origins: [`${CONFIG.url}/*`] });
  legacy.resolvePermission(false);
  await flush();
  const returning = await openPage({ status: { consent: true, signedIn: true, accountBound: true } });
  assert.equal(returning.nodes["sync-consent"].checked, true);
  assert.equal(returning.nodes["sync-consent"].disabled, true);
  assert.equal(returning.nodes["sync-button"].hidden, false);
  assert.equal(returning.requests.length, 0, "Opening an account page does not prompt for permissions");
  assert.equal(returning.nodes["last-sync"].textContent, "No successful sync yet.");

  assert.equal(returning.nodes["setup-section"].hidden, true);
  assert.equal(returning.nodes["automatic-section"].hidden, false);
  returning.nodes["auto-button"].listeners.click();
  await flush();
  assert.equal(returning.messages.at(-1).action, "pause");
  assert.equal(returning.requests.length, 0, "Pausing does not need new permissions");
  assert.equal(returning.nodes["auto-button"].attributes["aria-checked"], "false");
  assert.equal(returning.nodes["status-badge"].textContent, "Paused");
  assert.match(returning.nodes["sync-status"].textContent, /Sync now still works/);
  returning.nodes["auto-button"].listeners.click();
  assert.equal(returning.requests.length, 1, "Resuming can restore revoked permissions in the click stack");
  returning.resolvePermission(true);
  await flush();
  assert.equal(returning.nodes["auto-button"].attributes["aria-checked"], "true");
  await returning.updateStatus({ syncing: true });
  assert.equal(returning.nodes["sync-button"].disabled, true);
  assert.equal(returning.nodes["status-badge"].textContent, "Syncing…");
  await returning.updateStatus({ syncing: false, permissionGranted: false });
  assert.equal(returning.nodes["sync-button"].textContent, "Allow permissions & sync");
  await returning.updateStatus({ permissionGranted: true, lastSync: Date.now(), error: "" });
  assert.match(returning.nodes["last-sync"].textContent, /just now/);
  assert.equal(returning.nodes["sync-status"].hidden, true, "A healthy connection should not repeat explanatory status paragraphs");
  const sent = returning.messages.length;
  await returning.tick();
  assert.equal(returning.messages.length, sent, "The page's timer only re-renders; storage changes report the status");
  const pending = await openPage({ status: { pendingLogin: true } });
  assert.equal(pending.nodes["setup-section"].hidden, true);
  assert.equal(pending.nodes["signin-button"].hidden, true);
  assert.equal(pending.nodes["signout-button"].textContent, "Cancel sign-in");
  assert.match(pending.nodes["sync-status"].textContent, /opened tab/);
  assert.equal(pending.nodes["sync-consent"].disabled, true);
  await pending.updateStatus({ pendingLogin: false });
  assert.equal(pending.nodes["setup-section"].hidden, false, "Expired login is refreshed without user interaction");

  const failed = await openPage({ transportError: true });
  assert.equal(failed.nodes["error-banner"].hidden, false);
  assert.doesNotMatch(failed.nodes["error-banner"].textContent, /do-not-display|token/i);
  assert.equal(failed.nodes["status-badge"].textContent, "Unavailable", "A failed initial status read must not claim that the user is disconnected");
  assert.equal(failed.nodes["setup-section"].hidden, true);
  assert.equal(failed.nodes["refresh-button"].hidden, false);
  assert.equal(failed.nodes["refresh-button"].disabled, false);

  const loading = await openPage({ deferStatus: true });
  assert.equal(loading.nodes["page-loading"].hidden, false);
  assert.equal(loading.nodes["sync-content"].hidden, true, "Loading must remain distinct from a signed-out account");
  await loading.resolveStatus();
  assert.equal(loading.nodes["page-loading"].hidden, true);
  assert.equal(loading.nodes["sync-content"].hidden, false);

  // The sync ends while the answer to an earlier question is on its way.
  const late = { status: { signedIn: true, consent: true, lastSync: 1000, error: "" } };
  const lagging = await openPage(late);
  let release;
  late.gate = new Promise(resolve => { release = resolve; });
  await lagging.updateStatus({ syncing: true });
  await lagging.updateStatus({ syncing: false, lastSync: Date.now() });
  late.gate = null;
  release();
  await flush();
  assert.equal(lagging.nodes["status-badge"].textContent, "Connected", "A change during a status request is read afterwards");
  assert.match(lagging.nodes["last-sync"].textContent, /just now/);

  // The same for a change during an action: here the session ended.
  const expired = await openPage({ status: { signedIn: true, consent: true, accountBound: true, error: "" },
    syncResult: { signedIn: false, error: "Your cloud session expired. Sign in again." } });
  expired.nodes["sync-button"].listeners.click();
  expired.resolvePermission(true);
  await flush();
  assert.equal(expired.nodes["error-banner"].textContent, "Your cloud session expired. Sign in again.");
  assert.equal(expired.nodes["signin-button"].hidden, false, "An expired session offers the sign-in");
  assert.equal(expired.nodes["signin-button"].disabled, false);
  assert.equal(expired.nodes["signout-button"].hidden, true);

  const recovery = await openPage({ status: { signedIn: true, consent: true, lastSync: Date.now(), error: "" } });
  recovery.setTransportError(true);
  await recovery.updateStatus({});
  assert.equal(recovery.nodes["error-banner"].hidden, false);
  recovery.setTransportError(false);
  await recovery.updateStatus({});
  assert.equal(recovery.nodes["error-banner"].hidden, true, "A successful unchanged status response must clear a previous transport failure");
  assert.equal(recovery.nodes["refresh-button"].hidden, true);
  const savedConsent = await openPage({ status: { signedIn: false, consent: true, accountBound: true } });
  assert.equal(savedConsent.nodes["sync-consent"].checked, true, "Returning users retain saved consent");
  assert.match(savedConsent.nodes["account-note"].textContent, /same account to reconnect/);
  assert.match(html, /account\.css/);
  assert.doesNotMatch(html, /device-art|scope-grid|device-steps/);
  assert.match(html, /Google account information, preferences, ignore rules, and completed-download records to AnyDownload’s cloud service on Supabase/,
    "Consent must disclose the recipient and data categories without opening details");
  assert.match(html, /not end-to-end encrypted/);
  assert.match(html, /Cloud-account deletion is currently managed by the service administrator/);
  await ukrainianChecks();
  console.log("Cloud sync UI tests passed: private isolation, explicit consent, permissions, account binding, and safe status updates.");
  require("./support/finished.cjs")();
}

run().catch(error => { console.error(error); process.exitCode = 1; });
