"use client";

import type { ReactNode } from "react";
import { LazyMotion } from "framer-motion";

const loadMaxFeatures = () => import("@/components/motion-max-features").then((mod) => mod.default);

/** Upgrades the nearest subtree to `domMax` only on routes that use draggable pins or layout animations. */
export function MotionMax({ children }: { children: ReactNode }) {
  return (
    <LazyMotion features={loadMaxFeatures} strict>
      {children}
    </LazyMotion>
  );
}
