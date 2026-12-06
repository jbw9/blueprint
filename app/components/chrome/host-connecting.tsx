"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { PRIMARY } from "@/components/ui/dialog";
import { connectHost } from "@/lib/client/hosts";

/**
 * A project on an SSH host, opened while Blueprint has no tunnel to it yet: connects, then reads the
 * page again so the host's server draws its blueprint.
 */
export function HostConnecting({ host }: { host: string }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const connect = useCallback(() => {
    connectHost(host)
      .then(() => router.refresh())
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [host, router]);
  useEffect(connect, [connect]);
  const retry = () => {
    setError(null);
    connect();
  };
  return (
    <main className="flex min-h-0 flex-1 items-center justify-center bg-paper px-6">
      <div className="max-w-[440px] text-center">
        <p className="text-[14px] font-medium text-ink">{error ? `Couldn't reach ${host}` : `Connecting to ${host}…`}</p>
        <p className="mt-1.5 text-[12.5px] text-muted-slate">{error ?? "The project and its blueprint are on that host."}</p>
        {error ? (
          <button type="button" className={`${PRIMARY} mt-4`} onClick={retry}>
            Try again
          </button>
        ) : null}
      </div>
    </main>
  );
}
