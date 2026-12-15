import { providerVendorBadge } from "../providerDisplay";

interface VendorBadgeProps {
  provider: string;
  model?: string;
  className?: string;
}

/** Crisp deterministic vendor monogram. Decorative only — the adjacent
 *  provider/model text remains the accessible name. */
export function VendorBadge({ provider, model = "", className = "" }: VendorBadgeProps) {
  const spec = providerVendorBadge(provider, model);
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      className={`inline-block h-3.5 w-3.5 shrink-0 ${className}`}
      data-vendor={spec.key}
    >
      <rect x="0.5" y="0.5" width="15" height="15" rx="4" fill={spec.bg} stroke={spec.fg} strokeOpacity="0.35" />
      <text
        x="8"
        y="8"
        dy="0.35em"
        textAnchor="middle"
        fill={spec.fg}
        fontSize="6.2"
        fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
        fontWeight="700"
      >
        {spec.monogram}
      </text>
    </svg>
  );
}
