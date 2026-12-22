import React from 'react';
import { useAuth, Theme } from '../../context/AuthContext';

interface ThemeToggleProps {
  compact?: boolean;
}

export default function ThemeToggle({ compact }: ThemeToggleProps) {
  const { theme, setTheme } = useAuth();

  const options: { value: Theme; icon: string; label: string }[] = [
    { value: 'light', icon: '☀', label: 'Light' },
    { value: 'dark', icon: '🌙', label: 'Dark' },
    { value: 'system', icon: '⚙', label: 'System' },
  ];

  return (
    <div style={styles.container}>
      {options.map(({ value, icon, label }) => (
        <button
          key={value}
          className={theme === value ? '' : 'ghost'}
          style={{ padding: '0.3rem 0.6rem', fontSize: compact ? '1rem' : '0.85rem' }}
          onClick={() => setTheme(value)}
          title={label}
          aria-label={label}
        >
          {icon}
          {/* The word is hidden on phones (see .theme-label in global.css). */}
          {!compact && <span className="theme-label"> {label}</span>}
        </button>
      ))}
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  container: { display: 'flex', gap: '0.25rem', alignItems: 'center' },
};
