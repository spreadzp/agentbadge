"use client";

import { ErrorStateScreen } from "@/components/state-screen";

export default function ErrorPage({ error }: { error: Error }) {
  return <ErrorStateScreen code="UNAVAILABLE" detail={error.message} />;
}
