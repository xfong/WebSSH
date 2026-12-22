/** Built in by scripts/setup.sh; "dev" when run with the Vite dev server. */
export const WEBSSH_VERSION = import.meta.env.VITE_WEBSSH_VERSION || 'dev';

/** The WebSSH version in small, muted text (style: .app-version). */
export default function Version({ prefix = '' }: { prefix?: string }) {
  return (
    <span className="app-version" title="WebSSH version">
      {prefix}{WEBSSH_VERSION}
    </span>
  );
}
