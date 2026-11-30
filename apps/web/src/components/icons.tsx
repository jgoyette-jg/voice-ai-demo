/**
 * The fixed icon mapping (visualSystem.iconography): lucide-react at stroke 1.75, 18 px in admin and
 * 20 px in the workspace. Import glyphs from here by meaning (Glyph.held), not by lucide name, so
 * the mapping stays in one place. In the workspace every icon has a text label beside it.
 */
import {
  Activity,
  ArrowLeft,
  ArrowRightLeft,
  Bot,
  ReceiptCent,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Circle,
  CircleCheck,
  CircleDot,
  CircleSlash,
  CircleX,
  Clock,
  CloudOff,
  Copy,
  ExternalLink,
  Ear,
  EyeOff,
  FlaskConical,
  Gauge,
  Info,
  KeyRound,
  Keyboard,
  ListChecks,
  LoaderCircle,
  Lock,
  type LucideIcon,
  type LucideProps,
  Menu,
  Mic,
  MicOff,
  Monitor,
  Moon,
  OctagonX,
  Package,
  Phone,
  PhoneIncoming,
  PhoneOutgoing,
  Plug,
  RotateCw,
  Server,
  Settings,
  Sun,
  TriangleExclamationPoint,
  Unlink,
  UserRound,
  Users,
  WifiOff,
  Wrench,
  X,
} from 'lucide-react';
import type { ComponentType, SVGProps } from 'react';

export const ICON_STROKE = 1.75;
export const ICON_ADMIN = 18;
export const ICON_WORKSPACE = 20;

/** 'Already heard': an ear plus a warning triangle, one combined glyph (no lucide equivalent). */
export function EarAlert({ size = ICON_ADMIN, strokeWidth = ICON_STROKE, ...rest }: SVGProps<SVGSVGElement> & { size?: number; strokeWidth?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...rest}>
      <path d="M4 8.5a6.5 6.5 0 1 1 13 0c0 4.2-4.2 4.6-4.2 8.2a3.3 3.3 0 0 1-6.3 1.3" />
      <path d="M13.5 8.5a3 3 0 1 0-6 0" />
      <path d="M18.5 13.5 22 20h-7z" />
      <path d="M18.5 16v1.4" />
    </svg>
  );
}

/** A mic with a slash-circle: on, but nobody hears it. */
export function MicNobody({ size = ICON_ADMIN, strokeWidth = ICON_STROKE, ...rest }: SVGProps<SVGSVGElement> & { size?: number; strokeWidth?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...rest}>
      <rect x="6" y="2" width="6" height="11" rx="3" />
      <path d="M15 10v1a6 6 0 0 1-9.5 4.9" />
      <path d="M3 10v1a6 6 0 0 0 1 3.3" />
      <path d="M9 17v4" />
      <circle cx="18" cy="17" r="4" />
      <path d="m15.2 19.8 5.6-5.6" />
    </svg>
  );
}

type GlyphComponent = LucideIcon | typeof EarAlert;

/** Meaning to glyph. */
export const Glyph = {
  held: OctagonX,
  noTranslation: CloudOff,
  alreadyHeard: EarAlert,
  advisory: Info,
  anotherVoice: Users,
  interpreterLost: Unlink,
  handover: ArrowRightLeft,
  micOn: Mic,
  micMuted: MicOff,
  micNobody: MicNobody,
  inbound: PhoneIncoming,
  outbound: PhoneOutgoing,
  ai: Bot,
  lock: Lock,
  piiMasked: EyeOff,
  simulated: FlaskConical,
  gateBlocked: CircleSlash,
  retry: RotateCw,
  deferred: Moon,
  secrets: KeyRound,
  webhook: Plug,
  workers: Server,
  latency: Activity,
  error: CircleX,
  live: Circle,
  ok: CircleCheck,
  pending: LoaderCircle,
  clock: Clock,
  alert: TriangleExclamationPoint,
  disconnected: WifiOff,
  calls: Phone,
  history: ListChecks,
  callbacks: CalendarClock,
  packs: Package,
  tools: Wrench,
  health: Gauge,
  settings: Settings,
  shortcuts: Keyboard,
  close: X,
  check: Check,
  chevronDown: ChevronDown,
  chevronLeft: ChevronLeft,
  chevronRight: ChevronRight,
  back: ArrowLeft,
  external: ExternalLink,
  copy: Copy,
  menu: Menu,
  person: UserRound,
  themeLight: Sun,
  themeDark: Moon,
  themeSystem: Monitor,
  dot: CircleDot,
  billing: ReceiptCent,
} satisfies Record<string, GlyphComponent>;

export type GlyphName = keyof typeof Glyph;

/** A glyph by meaning. Decorative by default (aria-hidden); pass `label` when it stands alone. */
export function Icon({ name, size = ICON_ADMIN, label, className, ...rest }: { name: GlyphName; size?: number; label?: string; className?: string } & Omit<LucideProps, 'ref'>) {
  const C = Glyph[name] as ComponentType<Record<string, unknown>>;
  return (
    <C
      size={size}
      strokeWidth={ICON_STROKE}
      className={['icon', className].filter(Boolean).join(' ')}
      {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}
      {...rest}
    />
  );
}
