import { Suspense } from "react";
import { connection } from "next/server";
import HomeClient from "@/components/HomeClient";
import { getDownloadClientLabel } from "@/lib/download-client";

export default async function Home() {
  // Render per request so runtime env (Docker) is read, not the build machine's.
  await connection();
  return (
    <Suspense fallback={null}>
      <HomeClient
        mamBaseUrl={process.env.MAM_BASE_URL ?? "https://www.myanonamouse.net"}
        clientLabel={getDownloadClientLabel()}
      />
    </Suspense>
  );
}
