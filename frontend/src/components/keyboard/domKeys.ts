/**
 * domKeys.ts — turns on-screen key presses into DOM keyboard events.
 *
 * Used for GUI windows: the Xpra HTML5 client in the iframe listens for normal
 * keydown/keyup events on its document, so it receives these like presses on
 * a real keyboard, without calling into the client's own code.
 */

/** A key pressed on the on-screen keyboard, with the modifiers held for it. */
export interface KeyPress {
  /** simple-keyboard button name: a character, or a name such as "{enter}" */
  button: string;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

interface KeyInfo { key: string; code: string; keyCode: number }

/** Keys without a character: button → [key, code, keyCode] */
const NAMED: Record<string, [string, string, number]> = {
  '{esc}':        ['Escape', 'Escape', 27],
  '{bksp}':       ['Backspace', 'Backspace', 8],
  '{tab}':        ['Tab', 'Tab', 9],
  '{enter}':      ['Enter', 'Enter', 13],
  '{space}':      [' ', 'Space', 32],
  '{insert}':     ['Insert', 'Insert', 45],
  '{delete}':     ['Delete', 'Delete', 46],
  '{home}':       ['Home', 'Home', 36],
  '{end}':        ['End', 'End', 35],
  '{pageup}':     ['PageUp', 'PageUp', 33],
  '{pagedown}':   ['PageDown', 'PageDown', 34],
  '{arrowleft}':  ['ArrowLeft', 'ArrowLeft', 37],
  '{arrowup}':    ['ArrowUp', 'ArrowUp', 38],
  '{arrowright}': ['ArrowRight', 'ArrowRight', 39],
  '{arrowdown}':  ['ArrowDown', 'ArrowDown', 40],
};

/** Symbol keys of the US layout: [plain, shifted, code, keyCode] */
const SYMBOLS: [string, string, string, number][] = [
  ['`', '~', 'Backquote', 192], ['-', '_', 'Minus', 189], ['=', '+', 'Equal', 187],
  ['[', '{', 'BracketLeft', 219], [']', '}', 'BracketRight', 221], ['\\', '|', 'Backslash', 220],
  [';', ':', 'Semicolon', 186], ["'", '"', 'Quote', 222], [',', '<', 'Comma', 188],
  ['.', '>', 'Period', 190], ['/', '?', 'Slash', 191],
];
const SHIFTED_DIGITS = ')!@#$%^&*(';

/** Looks up a button. `shift` is true if typing it needs the Shift key. */
function lookUp(button: string): (KeyInfo & { shift: boolean }) | null {
  const named = NAMED[button];
  if (named) return { key: named[0], code: named[1], keyCode: named[2], shift: false };

  const fn = button.match(/^\{f(\d+)\}$/);
  if (fn) {
    const n = parseInt(fn[1], 10);
    return { key: `F${n}`, code: `F${n}`, keyCode: 111 + n, shift: false };
  }
  if (/^[a-z]$/i.test(button)) {
    const upper = button.toUpperCase();
    return {
      key: button, code: `Key${upper}`, keyCode: upper.charCodeAt(0), shift: button === upper,
    };
  }
  const digit = /^\d$/.test(button) ? parseInt(button, 10) : SHIFTED_DIGITS.indexOf(button);
  if (button.length === 1 && digit >= 0) {
    return { key: button, code: `Digit${digit}`, keyCode: 48 + digit, shift: !/\d/.test(button) };
  }
  const symbol = SYMBOLS.find(([plain, shifted]) => button === plain || button === shifted);
  if (symbol) {
    return { key: button, code: symbol[2], keyCode: symbol[3], shift: button === symbol[1] };
  }
  return null;
}

/**
 * Types a key into a page: presses the modifiers, presses and releases the
 * key, and releases the modifiers.
 *
 * @param swapCtrlMeta  Send Ctrl as Meta (⌘). The Xpra client exchanges the
 *                      two on Apple devices, so that ⌘C works as Ctrl+C.
 */
export function typeKey(target: Window, press: KeyPress, swapCtrlMeta: boolean): void {
  const info = lookUp(press.button);
  if (!info) return;

  const modifiers: { info: KeyInfo; flag: 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' }[] = [];
  if (press.ctrl) {
    modifiers.push(swapCtrlMeta
      ? { info: { key: 'Meta', code: 'MetaLeft', keyCode: 91 }, flag: 'metaKey' }
      : { info: { key: 'Control', code: 'ControlLeft', keyCode: 17 }, flag: 'ctrlKey' });
  }
  if (press.alt) {
    modifiers.push({ info: { key: 'Alt', code: 'AltLeft', keyCode: 18 }, flag: 'altKey' });
  }
  if (press.shift || info.shift) {
    modifiers.push({ info: { key: 'Shift', code: 'ShiftLeft', keyCode: 16 }, flag: 'shiftKey' });
  }

  const held = { ctrlKey: false, metaKey: false, altKey: false, shiftKey: false };
  // The event must come from the target page's own KeyboardEvent class
  const { KeyboardEvent: TargetEvent } = target as unknown as typeof globalThis;
  const send = (type: 'keydown' | 'keyup', { key, code, keyCode }: KeyInfo) => {
    const init = { key, code, keyCode, which: keyCode, ...held, bubbles: true, cancelable: true };
    target.document.dispatchEvent(new TargetEvent(type, init));
  };

  for (const m of modifiers) { held[m.flag] = true; send('keydown', m.info); }
  send('keydown', info);
  send('keyup', info);
  for (const m of modifiers.reverse()) { held[m.flag] = false; send('keyup', m.info); }
}
