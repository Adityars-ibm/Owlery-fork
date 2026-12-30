import { Bot, Compass, Hammer, Search, ShieldCheck, Users } from 'lucide-react';

export const ICON_STROKE = 1.75;

export const ICON_SIZE = {
  xs: 12,
  sm: 14,
  md: 16,
  lg: 20,
} as const;

interface OwlMarkProps {
  size?: number;
  className?: string;
}

export function OwlMark({ size = 18, className }: OwlMarkProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={ICON_STROKE}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M5.5 4.5 8.5 6.5h7l3-2V13a6.5 6.5 0 0 1-13 0V4.5Z" />
      <circle cx="9.5" cy="11.5" r="1.75" />
      <circle cx="14.5" cy="11.5" r="1.75" />
      <path d="m11 14.5 1 1.5 1-1.5" />
      <path d="M8.5 19.5h7" />
    </svg>
  );
}

interface BobcoinIconProps {
  size?: number;
  className?: string;
}

export function BobcoinIcon({ size = ICON_SIZE.xs, className }: BobcoinIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className ? `bobcoin-icon ${className}` : 'bobcoin-icon'}
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9.5" />
      <path d="M9.5 7.5h3.5a2.25 2.25 0 0 1 0 4.5H9.5V7.5Z" />
      <path d="M9.5 12h4a2.25 2.25 0 0 1 0 4.5H9.5V12Z" />
    </svg>
  );
}

interface AgentIconProps {
  name?: string | null;
  size?: number;
  className?: string;
}

function normalizeAgentRole(raw?: string | null): string {
  if (!raw) return '';
  return raw
    .replace(/^@+/, '')
    .trim()
    .toLowerCase()
    .replace(/-\d+$/, '');
}

export function AgentIcon({ name, size = ICON_SIZE.sm, className }: AgentIconProps) {
  switch (normalizeAgentRole(name)) {
    case 'researcher':
      return <Search size={size} strokeWidth={ICON_STROKE} className={className} aria-hidden="true" />;
    case 'architect':
      return <Compass size={size} strokeWidth={ICON_STROKE} className={className} aria-hidden="true" />;
    case 'builder':
      return <Hammer size={size} strokeWidth={ICON_STROKE} className={className} aria-hidden="true" />;
    case 'reviewer':
      return <ShieldCheck size={size} strokeWidth={ICON_STROKE} className={className} aria-hidden="true" />;
    case 'orchestrator':
    case 'lead':
      return <Users size={size} strokeWidth={ICON_STROKE} className={className} aria-hidden="true" />;
    default:
      return <Bot size={size} strokeWidth={ICON_STROKE} className={className} aria-hidden="true" />;
  }
}
