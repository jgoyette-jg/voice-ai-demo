/**
 * Buttons. 40 px minimum (48 with size="large": action bar, attention items, band actions).
 * Pending keeps the button's width and shows a spinner plus a progressive verb ('Claiming…'),
 * disabled until the response arrives. A disabled button can carry its reason (`disabledReason`),
 * shown under it and linked with aria-describedby: never a silent disabled control.
 */
import { type AnchorHTMLAttributes, type ButtonHTMLAttributes, forwardRef, type ReactNode, useId, useLayoutEffect, useRef, useState } from 'react';
import { Icon, type GlyphName } from './icons.tsx';

export type ButtonVariant = 'primary' | 'secondary' | 'outline' | 'danger' | 'ghost' | 'link';

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> {
  variant?: ButtonVariant;
  size?: 'normal' | 'large' | 'small';
  /** Shows a spinner and `pendingLabel`, keeps the width, and disables the button. */
  pending?: boolean;
  /** 'Claiming…', 'Returning…', 'Ending call…'. */
  pendingLabel?: string;
  icon?: GlyphName;
  /** Shown under the button when disabled, and announced with it. */
  disabledReason?: string | null;
  children: ReactNode;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'secondary', size = 'normal', pending = false, pendingLabel, icon, disabledReason, disabled, className, children, type = 'button', style, 'aria-describedby': describedBy, ...rest },
  ref,
) {
  const reasonId = useId();
  const inner = useRef<HTMLButtonElement | null>(null);
  const [minWidth, setMinWidth] = useState<number | undefined>(undefined);
  // Freeze the idle width so 'Claim' → 'Claiming…' never shifts the row.
  useLayoutEffect(() => {
    if (!pending && inner.current) setMinWidth(inner.current.offsetWidth);
  }, [pending, children]);
  const showReason = (disabled || pending) && disabledReason && !pending;
  const button = (
    <button
      ref={(el) => {
        inner.current = el;
        if (typeof ref === 'function') ref(el);
        else if (ref) ref.current = el;
      }}
      type={type}
      className={['btn', `btn-${variant}`, size !== 'normal' && `btn-${size}`, pending && 'is-pending', className].filter(Boolean).join(' ')}
      {...rest}
      // React never writes autoFocus to the DOM; this marker lets Dialog focus the safe button after showModal().
      data-autofocus={rest.autoFocus ? '' : undefined}
      disabled={disabled || pending}
      aria-busy={pending || undefined}
      aria-describedby={[describedBy, showReason ? reasonId : null].filter(Boolean).join(' ') || undefined}
      style={pending && minWidth ? { minWidth, ...style } : style}
    >
      {pending ? <Icon name="pending" className="spin" /> : icon ? <Icon name={icon} /> : null}
      <span>{pending && pendingLabel ? pendingLabel : children}</span>
    </button>
  );
  if (!showReason) return button;
  return (
    <span className="btn-with-reason">
      {button}
      <span id={reasonId} className="btn-reason">
        <Icon name="lock" size={14} /> {disabledReason}
      </span>
    </span>
  );
});

/** A link that looks like a button (navigation, never an action). */
export function LinkButton({ variant = 'secondary', size = 'normal', icon, className, children, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { variant?: ButtonVariant; size?: 'normal' | 'large' | 'small'; icon?: GlyphName }) {
  return (
    <a className={['btn', `btn-${variant}`, size !== 'normal' && `btn-${size}`, className].filter(Boolean).join(' ')} {...rest}>
      {icon ? <Icon name={icon} /> : null}
      <span>{children}</span>
    </a>
  );
}

/** An icon-only button: always has an accessible label and a tooltip. */
export function IconButton({ icon, label, size, className, ...rest }: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> & { icon: GlyphName; label: string; size?: number }) {
  return (
    <button type="button" className={['btn', 'btn-ghost', 'btn-icon', className].filter(Boolean).join(' ')} aria-label={label} title={label} {...rest}>
      <Icon name={icon} {...(size ? { size } : {})} />
    </button>
  );
}
