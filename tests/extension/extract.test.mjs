import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import {extractSelection} from "../../browser-extension/lib/extract.mjs";

function page({text = "Выделенный абзац", privateActive = false, privateRange = false,
  embeddedForm = false, protocol = "https:"} = {}) {
  const element = privateNode => ({nodeType: 1, closest: () => privateNode ? {} : null});
  const body = element(false);
  const document = {
    title: "Заголовок страницы", activeElement: element(privateActive),
    get body() { throw new Error("Whole-page extraction is forbidden"); },
    get cookie() { throw new Error("Cookie access is forbidden"); }
  };
  Object.defineProperty(document.activeElement, "value", {get() { throw new Error("Input value was accessed"); }});
  const selection = {
    rangeCount: 1, toString: () => text,
    getRangeAt: () => ({
      startContainer: {nodeType: 3, parentElement: privateRange ? element(true) : body},
      endContainer: {nodeType: 3, parentElement: body},
      cloneContents: () => ({querySelector: () => embeddedForm ? {} : null})
    })
  };
  const context = {
    document, window: {getSelection: () => selection},
    location: {protocol, href: "https://example.org/article?private=secret"},
    Date
  };
  return vm.runInNewContext("(" + extractSelection.toString() + ")()", context);
}

test("only explicitly selected page text is extracted", () => {
  const result = page();
  assert.equal(result.text, "Выделенный абзац");
  assert.equal(result.title, "Заголовок страницы");
  assert.equal(result.truncated, false);
});

test("empty selection never falls back to full page text", () => {
  const result = page({text: ""});
  assert.equal(result.text, "");
  assert.equal(result.error, undefined);
});

test("password/input/editor selections and ranges containing forms are excluded", () => {
  for (const scenario of [{privateActive: true}, {privateRange: true}, {embeddedForm: true}]) {
    const result = page(scenario);
    assert.ok(result.error);
    assert.equal(result.text, undefined);
    assert.equal(result.url, undefined);
  }
});

test("restricted browser pages are rejected and large selection is visibly truncated", () => {
  assert.ok(page({protocol: "chrome:"}).error);
  const result = page({text: "a".repeat(20000)});
  assert.equal(result.text.length, 16000);
  assert.equal(result.truncated, true);
});
