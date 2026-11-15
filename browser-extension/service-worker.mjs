import {extractSelection} from "./lib/extract.mjs";
import {sourceUrl, safeMessage, ActionJournal} from "./lib/core.mjs";

const MENU_ID = "studio-capture-selection";
let captureSequence = 0;
let journalQueue = Promise.resolve();

async function protectStorage() {
  await Promise.all([
    chrome.storage.local.setAccessLevel({accessLevel: "TRUSTED_CONTEXTS"}),
    chrome.storage.session.setAccessLevel({accessLevel: "TRUSTED_CONTEXTS"})
  ]);
}

async function captureTab(tab) {
  const sequence = ++captureSequence;
  try {
    if (!Number.isInteger(tab?.id) || !tab.url || !/^https?:\/\//u.test(tab.url)) {
      throw new Error("Откройте обычную страницу HTTP или HTTPS, выделите текст и нажмите значок расширения.");
    }
    const results = await chrome.scripting.executeScript({
      target: {tabId: tab.id},
      func: extractSelection
    });
    const extracted = results.find(item => item.frameId === 0)?.result;
    if (!extracted || extracted.error) throw new Error(extracted?.error || "Не удалось прочитать выделение.");
    const selected = sourceUrl(extracted.url);
    const capture = {
      id: crypto.randomUUID(),
      title: String(extracted.title || selected.url).slice(0, 200),
      url: selected.url,
      text: String(extracted.text || "").slice(0, 16000),
      capturedAt: extracted.capturedAt,
      stripped: selected.stripped,
      truncated: extracted.truncated === true
    };
    if (sequence === captureSequence) {
      await protectStorage();
      await chrome.storage.session.set({studioCapture: capture, studioCaptureError: null});
    }
    return {ok: true, capture};
  } catch (error) {
    const message = safeMessage(error.message, "Не удалось прочитать страницу.");
    const expected = /выдел|форм|редактор|HTTP|страниц|Служебн/u.test(message);
    const display = expected ? message :
      "Браузер не разрешил прочитать вкладку. Выделите текст и нажмите значок расширения или пункт «В студию» в меню страницы.";
    if (sequence === captureSequence) await chrome.storage.session.set({studioCaptureError: display});
    return {ok: false, error: display};
  }
}

function openAndCapture(tab) {
  // open() must be called synchronously in the user gesture, before any awaits.
  chrome.sidePanel.open({tabId: tab.id}).catch(() => {});
  void captureTab(tab);
}

chrome.runtime.onInstalled.addListener(() => {
  void protectStorage();
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: "В контент-студию: выделенный текст",
      contexts: ["selection"],
      documentUrlPatterns: ["https://*/*", "http://*/*"]
    });
  });
});
chrome.runtime.onStartup.addListener(() => { void protectStorage(); });
chrome.action.onClicked.addListener(openAndCapture);
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === MENU_ID) openAndCapture(tab);
});
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || sender.tab ||
      !sender.url?.startsWith(chrome.runtime.getURL(""))) return false;
  if (message?.type === "studio-capture-active") {
    chrome.tabs.query({active: true, lastFocusedWindow: true})
      .then(tabs => captureTab(tabs[0]))
      .then(sendResponse, () => sendResponse({ok: false, error: "Не удалось найти активную вкладку."}));
    return true;
  }
  if (message?.type === "studio-reserve-action") {
    // Serialize storage reads/writes across side panels in different windows.
    const reserve = journalQueue.catch(() => {}).then(async () => {
      if (typeof message.context !== "string" || message.context.length > 2300 ||
          !["material", "prepare", "campaign"].includes(message.action) ||
          !message.payload || typeof message.payload !== "object" ||
          JSON.stringify(message.payload).length > 30000) throw new Error("Некорректное действие.");
      await protectStorage();
      const stored = await chrome.storage.session.get("studioJournal");
      const journal = new ActionJournal(stored.studioJournal);
      const reservation = await journal.reserve(message.action, message.context, message.payload);
      await chrome.storage.session.set({studioJournal: journal.snapshot()});
      return {ok: true, requestId: reservation.requestId};
    });
    journalQueue = reserve;
    reserve.then(sendResponse, () => sendResponse({ok: false, error: "Не удалось сохранить номер действия. Попробуйте ещё раз."}));
    return true;
  }
  return false;
});
void protectStorage();
