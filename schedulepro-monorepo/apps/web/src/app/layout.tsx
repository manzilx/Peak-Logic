import type { ReactNode } from "react";
import { IBM_Plex_Sans } from "next/font/google";

import "../styles/global.css";

const font = IBM_Plex_Sans({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  display: "swap",
  variable: "--font-sans",
});

export const metadata = {
  title: "Peak Logic",
  description: "Concept by Manzil — intelligent construction schedule management platform"
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={font.variable}>
      <body className={font.className}>{children}</body>
    </html>
  );
}
