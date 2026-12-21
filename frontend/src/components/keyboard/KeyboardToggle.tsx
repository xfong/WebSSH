import { useCallback, useState } from 'react';

const STORAGE_PREFIX = 'keyboard:';

/**
 * Whether to show the on-screen keyboard on a kind of page. Off by default;
 * the choice is remembered in this browser.
 */
export function useKeyboardToggle(page: 'terminal' | 'gui'): [boolean, () => void] {
  const [shown, setShown] = useState(() => localStorage.getItem(STORAGE_PREFIX + page) === 'on');
  const toggle = useCallback(() => {
    setShown((prev) => {
      localStorage.setItem(STORAGE_PREFIX + page, prev ? 'off' : 'on');
      return !prev;
    });
  }, [page]);
  return [shown, toggle];
}

interface KeyboardToggleProps {
  shown: boolean;
  onToggle: () => void;
}

/** Toolbar button that shows and hides the on-screen keyboard. */
export default function KeyboardToggle({ shown, onToggle }: KeyboardToggleProps) {
  return (
    <button
      className={shown ? undefined : 'ghost'}
      onClick={onToggle}
      aria-label="Keyboard"
      aria-pressed={shown}
      title={shown ? 'Hide the on-screen keyboard' : 'Show the on-screen keyboard'}
    >
      ⌨<span className="wide-only"> Keyboard</span>
    </button>
  );
}
