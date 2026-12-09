import type { UnlockStep } from '@/lib/unlocks'

interface Props {
  steps: UnlockStep[]
}

// The next features this universe is building toward. Renders nothing once
// everything is unlocked, so established universes never see it.
export function UnlockTrack({ steps }: Props) {
  if (steps.length === 0) return null

  return (
    <section className="mb-6 rounded-xl border border-white/[.06] bg-surface p-4">
      <p className="text-[11px] font-semibold uppercase tracking-[0.2em] text-orange-400">
        Unlocking next
      </p>
      <ul className="mt-3 space-y-4">
        {steps.map((s) => (
          <li key={s.id}>
            <div className="flex items-baseline justify-between gap-3">
              <span className="font-bold text-fg">{s.name}</span>
              <span className="shrink-0 text-xs tabular-nums text-fg-dim">
                {s.current} of {s.target} {s.unit}
              </span>
            </div>
            {/* One segment per unit, so no computed widths are needed. */}
            <div
              className="mt-1.5 flex gap-0.5"
              role="progressbar"
              aria-label={s.name}
              aria-valuemin={0}
              aria-valuemax={s.target}
              aria-valuenow={s.current}
            >
              {Array.from({ length: s.target }, (_, i) => (
                <span
                  key={i}
                  className={`h-1.5 flex-1 rounded-full ${i < s.current ? 'bg-orange-400' : 'bg-surface-raised'}`}
                />
              ))}
            </div>
            <p className="mt-1 text-xs text-[#555570]">{s.goal}</p>
          </li>
        ))}
      </ul>
    </section>
  )
}
