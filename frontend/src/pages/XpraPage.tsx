/**
 * XpraPage.tsx
 *
 * Renders a GUI window tab. The Xpra HTML5 client is loaded in an iframe
 * that connects directly to the Xpra HTML5 server via the nginx proxy at
 * /xpra-proxy/PORT/. The backend provides the proxy URL via a REST call.
 *
 * A control socket monitors for admin notifications and force-close signals.
 *
 * The Xpra client has its own on-screen keyboard, switched on and off from
 * the toolbar inside the iframe.
 */

import React, { useEffect, useRef, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { io, Socket } from 'socket.io-client';
import { useAuth } from '../context/AuthContext';
import ThemeToggle from '../components/common/ThemeToggle';
import AdminNotification from '../components/common/AdminNotification';

export default function XpraPage() {
  const { nodeId } = useParams<{ nodeId: string }>();
  const { token, logout } = useAuth();
  const navigate = useNavigate();
  const controlSocketRef = useRef<Socket | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errorMsg, setErrorMsg] = useState('');
  const [adminMsg, setAdminMsg] = useState<string | null>(null);
  const [closeMsg, setCloseMsg] = useState('');
  const [nodeName, setNodeName] = useState<string>('GUI Window');
  const [xpraProxyUrl, setXpraProxyUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!token || !nodeId) return;
    const deviceId = sessionStorage.getItem('deviceId') || crypto.randomUUID();
    sessionStorage.setItem('deviceId', deviceId);

    // ── Fetch the Xpra proxy URL from the backend ─────────────────────────────
    fetch(`/api/v1/xpra-url/${nodeId}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json() as Promise<{ url: string; port: number }>;
      })
      .then(({ url }) => {
        setXpraProxyUrl(url);
        setStatus('ready');
      })
      .catch((err) => {
        setStatus('error');
        setErrorMsg(`Failed to get Xpra URL: ${err.message}`);
      });

    // ── Control socket: admin_notification and force_close_tabs ──────────────
    // nodeId lets the server put this socket in the node's room, so the tab
    // closes when this GUI window is closed from the tree or by an admin.
    const ctrl = io('/ws/control', {
      transports: ['websocket', 'polling'],
      auth: { token, deviceId, nodeId },
    });
    controlSocketRef.current = ctrl;

    ctrl.on('admin_notification', (d: { message: string }) => {
      setAdminMsg(d.message);
    });

    ctrl.on('force_close_tabs', (d: { nodeId?: string; deviceId?: string }) => {
      if (d.nodeId === nodeId || d.deviceId === deviceId) {
        ctrl.disconnect();
        window.close();
      }
    });

    ctrl.on('error', (e: { message: string }) => setCloseMsg(e.message));

    // Fetch node name from tree updates
    ctrl.on('tree_update', (d: { tree: unknown[] }) => {
      const name = _findNodeName(d.tree as TreeNodeLike[], nodeId);
      if (name) setNodeName(name);
    });

    return () => {
      ctrl.disconnect();
    };
  }, [token, nodeId]);

  function handleClose() {
    // The server closes this tab (force_close_tabs) once the window is gone.
    // Until then keep it open: the application may ask to save first.
    if (confirm(`Close ${nodeName}?`)) {
      setCloseMsg('Closing… If it stays open, check whether it is asking you to save.');
      controlSocketRef.current?.emit('close_node', { nodeId });
    }
  }

  return (
    <div style={styles.page}>
      {/* Toolbar */}
      <div style={styles.toolbar}>
        <span style={styles.toolbarTitle}>{nodeName}</span>
        <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
          {closeMsg && <span role="status" style={{ fontSize: '0.85rem' }}>{closeMsg}</span>}
          <ThemeToggle compact />
          <button className="danger" onClick={handleClose}>Close</button>
        </div>
      </div>

      {/* Admin notification modal */}
      {adminMsg && (
        <AdminNotification
          message={adminMsg}
          onAcknowledge={() => { setAdminMsg(null); logout(); navigate('/login'); }}
        />
      )}

      {/* Xpra HTML5 client via nginx proxy */}
      <div style={styles.xpraPanel}>
        {status === 'loading' && (
          <div style={styles.overlay}>Loading Xpra session…</div>
        )}
        {status === 'error' && (
          <div style={{ ...styles.overlay, color: 'var(--color-danger)' }}>
            {errorMsg}
          </div>
        )}
        {status === 'ready' && xpraProxyUrl && (
          <iframe
            src={xpraProxyUrl}
            style={styles.xpraFrame}
            title="Xpra GUI"
            allow="clipboard-read; clipboard-write"
          />
        )}
      </div>
    </div>
  );
}

// ── Helpers ───────────────────────────────────────────────────────────────────

interface TreeNodeLike {
  nodeId: string;
  name: string;
  children?: TreeNodeLike[];
}

function _findNodeName(tree: TreeNodeLike[], targetId: string): string | null {
  for (const node of tree) {
    if (node.nodeId === targetId) return node.name;
    if (node.children) {
      const found = _findNodeName(node.children, targetId);
      if (found) return found;
    }
  }
  return null;
}

// ── Styles ────────────────────────────────────────────────────────────────────

const styles: Record<string, React.CSSProperties> = {
  page: {
    display: 'flex',
    flexDirection: 'column',
    minHeight: '100vh',
    background: 'var(--color-bg)',
  },
  toolbar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: '0.5rem 1rem',
    background: 'var(--color-surface)',
    borderBottom: '1px solid var(--color-border)',
    position: 'sticky',
    top: 0,
    zIndex: 10,
  },
  toolbarTitle: { fontWeight: 600, fontSize: '0.9rem' },
  xpraPanel: {
    // Takes the space the toolbar leaves
    flex: '1 0 60vh',
    position: 'relative',
    background: '#1a1a1a',
  },
  // Positioned, because a percentage height has no effect in a panel whose
  // own height is not fixed: the iframe would fall back to 150px.
  xpraFrame: {
    position: 'absolute',
    inset: 0,
    width: '100%',
    height: '100%',
    border: 'none',
  },
  overlay: {
    position: 'absolute',
    inset: 0,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    color: '#888',
    fontSize: '1rem',
  },
};
