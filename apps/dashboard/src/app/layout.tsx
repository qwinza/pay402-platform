import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Pay402 Control Plane",
  description: "API Monetization Gateway & Agent Wallet Firewall Console",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body className="min-h-screen antialiased selection:bg-emerald-500/30 selection:text-emerald-200">
        {children}
      </body>
    </html>
  );
}

