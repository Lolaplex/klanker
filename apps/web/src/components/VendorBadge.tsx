import { providerVendorBadge } from "../providerDisplay";

interface VendorBadgeProps {
  provider: string;
  model?: string;
  className?: string;
}

/** Vendor-icon seam. `providerVendorBadge` keeps vendor/family detection and
 *  the registry contract alive; real vendor SVG assets will plug into this
 *  exact component later. Until those assets exist, placeholder monograms
 *  deliberately render nothing. */
export function VendorBadge({ provider, model = "" }: VendorBadgeProps) {
  void providerVendorBadge(provider, model);
  return null;
}
