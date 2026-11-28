// CDP 将按键送到指定的离屏页面；整个过程都在该页面内模拟焦点。
const keyCodes = { Tab: 9, Enter: 13, Escape: 27, ArrowUp: 38 };

module.exports = async function offscreenKeyboard(client) {
  client.attach('1.3');
  await client.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  return async (key) => {
    if (!Object.hasOwn(keyCodes, key)) throw new Error('Unknown fixture key: ' + key);
    const event = { key, code: key, windowsVirtualKeyCode: keyCodes[key] };
    const down = key === 'Enter' ? { type: 'keyDown', text: '\r' } : { type: 'rawKeyDown' };
    await client.sendCommand('Input.dispatchKeyEvent', { ...event, ...down });
    await client.sendCommand('Input.dispatchKeyEvent', { ...event, type: 'keyUp' });
  };
};
