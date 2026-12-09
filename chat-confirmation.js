"use strict";
const { currentApiRequestContext } = require("./api-server");
const { AsyncLocalStorage } = require("node:async_hooks");
const commandConfirmation = new AsyncLocalStorage();
function withCommandConfirmation(native, method, options, work) {
  const { _chatConfirmationId, ...params } = options || {};
  if (!_chatConfirmationId) return work(params);
  const provider = native.extensions.getExtension("simple-local.simple-experiment");
  if (!provider?.isActive || typeof provider.exports?.takeChatConfirmation !== "function") throw Error("CHAT_CONFIRMATION_UNAVAILABLE");
  // Callback guards stay in-process; the handoff binds all serializable targets.
  const bridge = provider.exports.takeChatConfirmation(_chatConfirmationId, method, JSON.parse(JSON.stringify(params)));
  return commandConfirmation.run(bridge, () => { bridge.assertCurrent(); return work(params); });
}
// A companion handoff comes from the active Extension Host call, never an HTTP confirm flag.
function confirmationVscode(native) {
  const window = new Proxy(native.window, { get(target, key) {
    const original = Reflect.get(target, key);
    if (!["showInformationMessage", "showWarningMessage", "showErrorMessage", "showQuickPick", "showInputBox", "showOpenDialog", "showSaveDialog"].includes(String(key))) return original;
    return (...args) => {
      const bridge = currentApiRequestContext()?.chatConfirmation || commandConfirmation.getStore();
      return bridge ? bridge.run(() => bridge.window[key](...args)) : original.apply(target, args);
    };
  } });
  return { ...native, window };
}
module.exports = { confirmationVscode, withCommandConfirmation };
