"use client";

import { useEffect } from "react";
import { captureFirstTouch } from "@/lib/attribution/first-touch";

/**
 * Records the campaign link a visitor arrived through, when the marketing
 * layout mounts (lib/attribution/first-touch.ts). The register page, outside
 * that layout, calls captureFirstTouch itself. Renders nothing.
 */
export function FirstTouchCapture() {
  useEffect(() => {
    captureFirstTouch();
  }, []);

  return null;
}
