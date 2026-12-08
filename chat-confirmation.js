"use strict";
const { currentApiRequestContext } = require("./api-server");
// A companion handoff comes from the active Extension Host call, never an HTTP confirm flag.
function confirmationVscode(native) {
  const window = new Proxy(native.window, { get(target, key) {
    const original = Reflect.get(target, key);
    if (!["showInformationMessage", "showWarningMessage", "showErrorMessage", "showQuickPick", "showInputBox", "showOpenDialog", "showSaveDialog"].includes(String(key))) return original;
    return (...args) => {
      const bridge = currentApiRequestContext()?.chatConfirmation;
      return bridge ? bridge.run(() => bridge.window[key](...args)) : original.apply(target, args);
    };
  } });
  return { ...native, window };
}
module.exports = { confirmationVscode };
