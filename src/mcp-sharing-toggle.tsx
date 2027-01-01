/**
 * Per-server MCP sharing switch injected into DSH's custom MCP server editor (`[data-custom-server-page]`).
 *
 * Reads and writes `excludedSharedMcpServers` on this plugin's own Settings form (`harness-plugin`), matching the
 * "允许共享" switch in `dsh-agent-packages`: changes save immediately without dirtying the host server form, and stay
 * live-synced across DSH Settings and `dsh-agent-packages`.
 */

import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client';
import type { InjectFace } from '@deepseek-ai/dsh-client-ui-slots';
import type { Settings } from './settings.js';

export const MCP_SHARING_ATTRIBUTE = 'data-hp-mcp-sharing';
const SHARED_MCP_SERVER_RE = /^[A-Za-z0-9_-]{1,32}$/;

type Translate = (key: McpSharingLocaleKey) => string;

export const mcpSharingZh = {
  'mcpSharing.label': '允许共享',
  'mcpSharing.saving': '正在保存共享设置…',
  'mcpSharing.globalOff': '全局共享已关闭，开启「共享 DSH MCP 工具」后生效。',
  'mcpSharing.allowed': '其他端优先使用原生 MCP，缺少时可借用 DSH 服务。',
  'mcpSharing.denied': '其他端无法通过桥接使用此服务，原生配置不受影响。',
  'mcpSharing.failed': '保存共享设置失败，请重试。',
};

export const mcpSharingEn: Record<keyof typeof mcpSharingZh, string> = {
  'mcpSharing.label': 'Allow sharing',
  'mcpSharing.saving': 'Saving sharing setting…',
  'mcpSharing.globalOff': 'Global sharing is off; enable “Share DSH MCP tools” for this to take effect.',
  'mcpSharing.allowed': 'Other Harnesses prefer native MCP and can borrow this DSH server when unavailable.',
  'mcpSharing.denied': 'Other Harnesses cannot use this server through the bridge; native configs are unchanged.',
  'mcpSharing.failed': 'Failed to save sharing setting. Please try again.',
};

export type McpSharingLocaleKey = keyof typeof mcpSharingZh;

export const mcpSharingStyles = ''
  + `[${MCP_SHARING_ATTRIBUTE}]:empty{display:none}`
  + '.hp-mcp-share{display:flex;align-items:center;justify-content:space-between;gap:10px 24px;padding-top:12px;border-top:.5px solid var(--dsw-alias-border-l3)}'
  + '.hp-mcp-share-copy{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 0}'
  + '.hp-mcp-share-title{font-size:13px;font-weight:500;line-height:18px;color:var(--dsw-alias-label-primary);cursor:pointer}'
  + '.hp-mcp-share-title[data-disabled]{cursor:default;opacity:.65}'
  + '.hp-mcp-share-hint{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}'
  + '.hp-mcp-share-error{font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere}';

export type McpSharingInjected = {
  hooks: { harnessSettings: ConfigForm<Settings> };
  form: ConfigForm<Settings>;
};

export type McpSharingOverlayProps = InjectFace<McpSharingInjected> & {
  t: Translate;
};

/** Computes the next `excludedSharedMcpServers` list for a server toggle without mutating the input array. */
export function nextExcludedMcpServers(excluded: readonly string[] | undefined, serverName: string, allowed: boolean): string[] {
  const list = excluded ?? [];
  if (allowed) return list.filter(name => name !== serverName);
  return list.includes(serverName) ? [...list] : [...list, serverName];
}

export interface CustomServerPageTarget {
  page: HTMLElement;
  serverName: string;
  footer: Element | null;
}

/**
 * Finds the active existing custom MCP server editor (`data-custom-server-page="<name>"`).
 * Skips the "Add server" dialog whose attribute is empty, and ignores invalid server names.
 */
export function findCustomServerPage(root: ParentNode, ignore?: Element): CustomServerPageTarget | null {
  for (const page of root.querySelectorAll<HTMLElement>('[data-custom-server-page]')) {
    const serverName = page.getAttribute('data-custom-server-page')?.trim() ?? '';
    if (!SHARED_MCP_SERVER_RE.test(serverName)) continue;
    const children = Array.from(page.children).filter(child => child !== ignore);
    // shortcut: DSH's ServerDetail footer has no data attribute, so it is matched by its CSS-module class substring
    // with a fallback to the last direct div child; switch to a data attribute if the host ever adds one.
    const footer = children.find(child => child.matches('[class*="footer"]'))
      ?? [...children].reverse().find(child => child.tagName === 'DIV')
      ?? null;
    return { page, serverName, footer };
  }
  return null;
}

function useCustomServerHost(enabled: boolean): { host: HTMLElement; serverName: string } | null {
  const [host] = useState(() => {
    const element = document.createElement('div');
    element.setAttribute(MCP_SHARING_ATTRIBUTE, '');
    return element;
  });
  const [serverName, setServerName] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled) {
      host.remove();
      setServerName(null);
      return;
    }
    const place = () => {
      const found = findCustomServerPage(document.body, host);
      if (!found) {
        if (host.isConnected) host.remove();
        setServerName(prev => prev === null ? prev : null);
        return;
      }
      const inPlace = host.isConnected
        && host.parentElement === found.page
        && (found.footer ? host.nextElementSibling === found.footer : found.page.lastElementChild === host);
      if (!inPlace) {
        if (found.footer) found.footer.before(host);
        else found.page.append(host);
      }
      setServerName(prev => prev === found.serverName ? prev : found.serverName);
    };
    place();
    const observer = new MutationObserver(place);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-custom-server-page'],
    });
    return () => {
      observer.disconnect();
      host.remove();
      setServerName(null);
    };
  }, [enabled, host]);

  return serverName ? { host, serverName } : null;
}

export function McpSharingOverlay({ useHarnessSettings, form, t }: McpSharingOverlayProps) {
  const snapshot = useHarnessSettings(value => value);
  const ready = snapshot.status === 'ready' && snapshot.value !== undefined;
  const placed = useCustomServerHost(ready);
  const switchId = useId();
  const hintId = useId();
  const [pending, setPending] = useState<string>();
  const [failed, setFailed] = useState<string>();
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  if (!ready || !placed || !snapshot.value) return null;

  const { host, serverName } = placed;
  const excluded = snapshot.value.excludedSharedMcpServers ?? [];
  const sharingEnabled = snapshot.value.shareMcpTools === true;
  const allowed = !excluded.includes(serverName);
  const saving = pending === serverName;
  const hasError = failed === serverName;
  const disabled = !snapshot.writable || saving;
  const hint = saving
    ? t('mcpSharing.saving')
    : !sharingEnabled
      ? t('mcpSharing.globalOff')
      : allowed
        ? t('mcpSharing.allowed')
        : t('mcpSharing.denied');

  const onToggle = () => {
    if (disabled) return;
    const target = serverName;
    const next = nextExcludedMcpServers(excluded, target, !allowed);
    setFailed(prev => prev === target ? undefined : prev);
    setPending(target);
    void form.set('excludedSharedMcpServers', next).then(
      ok => {
        if (!mounted.current) return;
        setPending(prev => prev === target ? undefined : prev);
        if (!ok) setFailed(target);
      },
      () => {
        if (!mounted.current) return;
        setPending(prev => prev === target ? undefined : prev);
        setFailed(target);
      },
    );
  };

  return createPortal(
    <div className="hp-mcp-share" data-server={serverName}>
      <div className="hp-mcp-share-copy">
        <label htmlFor={switchId} className="hp-mcp-share-title" data-disabled={disabled ? '' : undefined}>{t('mcpSharing.label')}</label>
        <span id={hintId} className="hp-mcp-share-hint">{hint}</span>
        {hasError && <span role="alert" className="hp-mcp-share-error">{t('mcpSharing.failed')}</span>}
      </div>
      <button
        id={switchId}
        type="button"
        role="switch"
        aria-checked={allowed}
        aria-describedby={hintId}
        className="hp-switch"
        disabled={disabled}
        onClick={onToggle}
      >
        <span className="hp-switch-thumb" />
      </button>
    </div>,
    host,
  );
}
