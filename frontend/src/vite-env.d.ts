/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Set by scripts/setup.sh when it builds the frontend, e.g. "2026.12.22b1". */
  readonly VITE_WEBSSH_VERSION?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
