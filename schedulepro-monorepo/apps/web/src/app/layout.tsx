import type { ReactNode } from "react";

import "../styles/global.css";

export const metadata = {
  title: "Peak Logic",
  description: "Concept by Manzil — intelligent construction schedule management platform"
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
