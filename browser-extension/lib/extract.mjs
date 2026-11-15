// This function is serialized by chrome.scripting.executeScript. Keep all helpers inside.
// It reads the explicit selection only; it never reads input values, cookies or page storage.
export function extractSelection() {
  const blocked = "form,input,textarea,select,[contenteditable]:not([contenteditable='false']),[role='textbox'],script,style";
  const elementFor = node => node?.nodeType === 1 ? node : node?.parentElement;
  const insidePrivateField = node => Boolean(elementFor(node)?.closest(blocked));
  if (!["https:", "http:"].includes(location.protocol)) {
    return {error: "Откройте обычную веб-страницу. Служебные вкладки браузера не поддерживаются."};
  }
  if (insidePrivateField(document.activeElement)) {
    return {error: "Выделите текст статьи вне формы, поля ввода или редактора. Содержимое форм не считывается."};
  }
  const selection = window.getSelection();
  if (selection) {
    for (let index = 0; index < selection.rangeCount; index += 1) {
      const range = selection.getRangeAt(index);
      if (insidePrivateField(range.startContainer) || insidePrivateField(range.endContainer)) {
        return {error: "Выделение затрагивает форму или редактор. Выберите только текст страницы."};
      }
      const fragment = range.cloneContents();
      if (fragment.querySelector?.(blocked)) {
        return {error: "Выделение содержит поля формы или редактор. Выберите меньший фрагмент текста."};
      }
    }
  }
  const raw = selection ? selection.toString().trim() : "";
  return {
    title: document.title.slice(0, 200),
    url: location.href,
    text: raw.slice(0, 16000),
    truncated: raw.length > 16000,
    capturedAt: new Date().toISOString()
  };
}
