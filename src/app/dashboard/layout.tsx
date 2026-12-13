"use client";

import { useEffect, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/features/auth/auth-provider";
import { HomeShell } from "@/components/home/home-shell";
import { Footer } from "@/components/home/footer";
import { DashboardPolling } from "@/components/dashboard/dashboard-polling";
import { DashTabs } from "@/components/dashboard/dash-tabs";
import { SkeletonPage } from "@/components/dashboard/skeleton";

export default function DashboardLayout({ children }: { children: ReactNode }) {
  const { user, loading, loggingOut } = useAuth();
  const router = useRouter();

  // Warm the routes people jump to most.
  useEffect(() => {
    if (!user) return;
    for (const href of ["/dashboard/leaderboard", "/dashboard/members", "/dashboard/activity"]) router.prefetch(href);
  }, [user, router]);

  useEffect(() => {
    // Another tab can sign out after Next has cached a signed-in redirect for /login.
    // A local sign-out already has a destination. Let it reach the shared logout service.
    if (!loading && !loggingOut && !user) window.location.replace("/login");
  }, [user, loading, loggingOut]);

  return (
    <HomeShell>
      <main className="relative min-h-[100svh] bg-[var(--paper)] pb-24 pt-28 text-[var(--ink)] sm:pt-32">
        <div className="mx-auto max-w-7xl px-5 sm:px-8">
          {loading || loggingOut || !user ? (
            <SkeletonPage />
          ) : (
            <DashboardPolling key={user.id} viewerId={user.id}>
              <DashTabs />
              {children}
            </DashboardPolling>
          )}
        </div>
      </main>
      <Footer />
    </HomeShell>
  );
}
