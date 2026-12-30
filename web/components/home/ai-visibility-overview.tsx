'use client';

import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';

// =============================================================================
// GEO row — Julian Farah's four numbers (Owner 2026-08-24).
// Headline SEO cards above stay Jurgen's. Numbers match that 40px display size.
// Dynamics: green if the count rose or position improved (lower is better);
// red if the count fell or position worsened.
// =============================================================================

const GEO_PULSE = 'https://jurgen-seo.dasexperten.workers.dev/home-geo';

type GeoTone = 'good' | 'bad' | 'neutral' | string;

type GeoCard = {
  id: string;
  label: string;
  value: number;
  hint: string;
  tone?: GeoTone;
};

type AiSearchRow = {
  key: string;
  clicks: number;
  impressions: number;
};

type AiSearchPulse = {
  day?: string | null;
  clicks_7d?: number;
  impressions_7d?: number;
  top_countries?: AiSearchRow[];
  top_pages?: AiSearchRow[];
};

type GeoPulse = {
  ok: boolean;
  day_gsc?: string | null;
  day_bots?: string | null;
  cards: GeoCard[];
  ai_search?: AiSearchPulse | null;
};

// Phone labels — short so nothing is cut (Owner 2026-11-08).
const GEO_SHORT: Record<string, string> = {
  shown: 'Impr.', visited: 'Clicks', position: 'Position', ai_reads: 'AI crawls', ai_clicks: 'AI clicks',
};

function shortPath(url: string): string {
  return url.replace(/^https?:\/\/[^/]+/, '') || '/';
}

function fmt(n: number): string {
  if (!Number.isFinite(n)) return '—';
  return Math.round(n).toLocaleString('en-US');
}

function hintColor(tone?: GeoTone): string {
  if (tone === 'good') return 'var(--status-success)';
  if (tone === 'bad') return 'var(--brand-rot)';
  return 'var(--fg-3)';
}

export default function AiVisibilityOverview() {
  const [pulse, setPulse] = useState<GeoPulse | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch(GEO_PULSE)
      .then((r) => r.json())
      .then((j) => {
        if (j && j.ok && Array.isArray(j.cards)) setPulse(j);
        else setPulse({ ok: false, cards: [] });
      })
      .catch(() => setPulse({ ok: false, cards: [] }))
      .finally(() => setLoading(false));
  }, []);

  const cards = pulse?.cards ?? [];
  const aiSearch = pulse?.ai_search ?? null;
  const topCountries = aiSearch?.top_countries ?? [];
  const topPages = aiSearch?.top_pages ?? [];
  const asOf = pulse?.day_gsc || pulse?.day_bots || '—';

  return (
    <section>
      <div
        className="overflow-hidden"
        style={{ border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-lg)', background: 'var(--paper)' }}
      >
        <div
          style={{
            height: '4px',
            background:
              'linear-gradient(90deg, var(--brand-schwarz) 0 33.33%, var(--brand-rot) 33.33% 66.66%, var(--brand-gold) 66.66% 100%)',
          }}
        />

        <div style={{ padding: '20px 24px 24px' }}>
          <div style={{ marginBottom: '16px' }}>
            <div className="flex items-baseline justify-between">
              <div className="dx-eyebrow-rot">Search &amp; AI Pulse</div>
              <span style={{ fontSize: '11px', color: 'var(--fg-3)' }}>
                {loading ? 'Loading…' : `as of ${asOf}`}
              </span>
            </div>
          </div>

          <div className={`grid gap-4 dx-metrics-grid ${cards.length >= 5 ? 'grid-cols-5' : 'grid-cols-4'}`}>
            {loading &&
              [0, 1, 2, 3].map((i) => (
                <AuthCard key={i} label="…" value={null} hint="" />
              ))}
            {!loading &&
              cards.map((c) => (
                <AuthCard
                  key={c.id}
                  label={c.label}
                  short={GEO_SHORT[c.id]}
                  value={fmt(c.value)}
                  hint={(c.hint || '').replace(/\s*\([^)]*\)\s*$/, '')}
                  tone={c.tone}
                />
              ))}
            {!loading && cards.length === 0 && (
              <div style={{ gridColumn: '1 / -1', fontSize: '13px', color: 'var(--fg-3)' }}>
                Search &amp; AI pulse pending — snapshot has not landed a row yet.
              </div>
            )}
          </div>

          {!loading && (topCountries.length > 0 || topPages.length > 0) && (
            <div
              className="grid grid-cols-1 md:grid-cols-2 gap-4 mt-4 pt-4"
              style={{ borderTop: '1px solid var(--border-hairline)', fontSize: '13px' }}
            >
              <div>
                <div style={{ fontSize: '11px', fontWeight: 700, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'var(--fg-3)', marginBottom: '6px' }}>
                  Google AI Top Countries (7d · {fmt(aiSearch?.clicks_7d ?? 0)} clicks)
                </div>
                <div className="space-y-1">
                  {topCountries.slice(0, 3).map((r) => (
                    <div key={r.key} className="flex items-center justify-between gap-2">
                      <span style={{ color: 'var(--fg-1)', fontWeight: 600 }}>{r.key.toUpperCase()}</span>
                      <span style={{ color: 'var(--fg-2)' }}>{fmt(r.clicks)} clicks · {fmt(r.impressions)} impr.</span>
                    </div>
                  ))}
                </div>
              </div>
              <div>
                <div style={{ fontSize: '11px', fontWeight: 700, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'var(--fg-3)', marginBottom: '6px' }}>
                  Google AI Top Pages (7d)
                </div>
                <div className="space-y-1">
                  {topPages.slice(0, 3).map((r) => (
                    <div key={r.key} className="flex items-center justify-between gap-2">
                      <span className="truncate" style={{ color: 'var(--fg-1)', fontWeight: 600 }} title={r.key}>
                        {shortPath(r.key)}
                      </span>
                      <span className="whitespace-nowrap" style={{ color: 'var(--fg-2)' }}>{fmt(r.clicks)} clicks</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {!loading && topCountries.length === 0 && topPages.length === 0 && cards.length > 0 && (
            <div style={{ marginTop: '12px', fontSize: '12px', color: 'var(--fg-3)' }}>
              Google AI Search breakdown (AI Overviews / AI Mode) — awaiting first nightly snapshot (00:45 UTC).
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

function AuthCard({
  label,
  short,
  value,
  hint,
  tone,
}: {
  label: string;
  short?: string;
  value: string | null;
  hint: string;
  tone?: GeoTone;
}) {
  return (
    <div
      style={{
        backgroundColor: 'var(--paper)',
        border: '1px solid var(--border-hairline)',
        borderRadius: 'var(--radius-md)',
        padding: '20px 22px',
        position: 'relative',
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
      }}
    >
      {/* Same reserved two-line label as the SEO tiles above — the figures in
          both blocks must sit on one line across the row. */}
      <div className="dx-metric-label" style={{ color: 'var(--fg-2)', lineHeight: 1.25, minHeight: '2.5em' }}>
        <span className="dx-label-full">{label}</span>
        <span className="dx-label-short">{short || label}</span>
      </div>
      <div
        className="dx-num dx-metric-value"
        style={{
          fontFamily: 'var(--font-display)',
          fontSize: 'clamp(24px, 7vw, 40px)',
          fontWeight: 900,
          lineHeight: 1.05,
          color: 'var(--fg-1)',
          marginTop: '12px',
        }}
      >
        {value === null ? (
          <Loader2 className="h-7 w-7 animate-spin inline-block" style={{ color: 'var(--fg-3)' }} />
        ) : (
          value
        )}
      </div>
      {hint ? (
        <div
          className="dx-metric-hint"
          style={{ fontSize: 'var(--fs-body-sm)', color: hintColor(tone), fontWeight: 600, marginTop: 'auto', paddingTop: '8px' }}
        >
          {hint}
        </div>
      ) : null}
    </div>
  );
}
