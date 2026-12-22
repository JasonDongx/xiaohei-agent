import type { ProviderKind } from '../../../src/desktop/protocol.ts';
import { PROVIDER_LOGO_HTML } from './provider-logos.ts';

/** 厂商 logo（原版素材，透明纯净显示）；预置的 Magpie 用鸟形图标，其它自定义来源用插头图标。 */
export function ProviderLogo({ id, kind, size = 'md' }: { id: string; kind: ProviderKind; size?: 'sm' | 'md' | 'lg' }) {
  const key = id === 'magpie' ? 'magpie' : kind === 'custom' ? 'custom' : id;
  const tint = id === 'magpie' ? 'magpie' : kind === 'custom' ? 'custom' : id;
  const html = PROVIDER_LOGO_HTML[key] ?? PROVIDER_LOGO_HTML.custom;
  return (
    <span
      className={`provider-logo provider-logo-${size} tint-${tint}`}
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
