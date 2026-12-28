import { lazy, Suspense } from "react";
import type { WorkshopProps } from "../components/workshop/Workshop";
import { registerNativeTab } from "./nativeMounts";

const Workshop = lazy(() => import("../components/workshop/Workshop"));

export const WORKSHOP_TAB_KEY = "builtin.workshop:workshop";

/** Where a person has their own plugins built and changed. */
registerNativeTab("builtin.workshop", "workshop", (props) => (
  <Suspense fallback={null}>
    <Workshop {...(props as unknown as WorkshopProps)} />
  </Suspense>
));
