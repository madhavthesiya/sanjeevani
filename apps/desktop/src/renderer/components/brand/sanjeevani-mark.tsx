import { type ReactNode } from 'react'
import {
  SANJEEVANI_MARK_BLADES,
  SANJEEVANI_MARK_SMALL_BLADES,
  SANJEEVANI_MARK_SMALL_VIEWBOX,
  SANJEEVANI_MARK_VIEWBOX,
} from '@/lib/brand/sanjeevani-mark'
import { cn } from '@/lib/utils'

/**
 * Sanjeevani's mark: a herb sprig of six leaves, three pairs climbing a stem. It is one flat
 * colour, the text colour of wherever it sits: white on the dark brand ground, the foreground or
 * the primary in the app. Nothing fills the gaps between the leaves, which are what make it read.
 *
 * The box is the mark's own (240 by 185), so a square `size-*` class letterboxes it. Use
 * `optical="small"` at 24px and under: the same leaves narrowed, which keeps the gaps between
 * the pairs open at that size.
 *
 * Each leaf is its own `<path>`, in order from the outer left to the outer right, because the
 * sign-in page moves them one at a time (`styles/auth-arrival.css`).
 */
export function SanjeevaniMark(props: {
  readonly className: string | undefined
  readonly optical?: 'standard' | 'small'
}): ReactNode {
  const small = props.optical === 'small'
  return (
    <svg
      viewBox={small ? SANJEEVANI_MARK_SMALL_VIEWBOX : SANJEEVANI_MARK_VIEWBOX}
      fill="currentColor"
      aria-hidden
      focusable="false"
      className={cn('size-5', props.className)}
    >
      {(small ? SANJEEVANI_MARK_SMALL_BLADES : SANJEEVANI_MARK_BLADES).map((blade) => (
        <path key={blade} d={blade} />
      ))}
    </svg>
  )
}

/**
 * The lockup: the mark and the name, set lowercase in the app's
 * heading face, semibold and tight, in one colour with the mark. The mark stands from the
 * baseline to the top of the d (0.7em in Figtree), which is the proportion of the logo files in
 * `docs/brand`. Size it with a text size; the mark follows.
 */
export function SanjeevaniLockup(props: {
  readonly className: string | undefined
  /** Pass `small` when the text is under about 28px, so the mark keeps its gaps. */
  readonly optical: 'standard' | 'small'
}): ReactNode {
  return (
    <span
      data-testid="sanjeevani-lockup"
      className={cn(
        'inline-flex items-baseline gap-[0.3em] font-heading leading-none font-semibold tracking-tight lowercase',
        props.className,
      )}
    >
      <SanjeevaniMark className="h-[0.7em] w-auto shrink-0" optical={props.optical} />
      <span>sanjeevani</span>
    </span>
  )
}
